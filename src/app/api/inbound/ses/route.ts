import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireAwsConfig } from "@/lib/aws/config";
import { deleteObject, getObject } from "@/lib/aws/s3";
import { getSesReceivingState, SES_OBJECT_PREFIX } from "@/lib/aws/ses-receiving";
import { intakeProviderMail } from "@/lib/email/provider-intake";
import { parseSesNotification, safeEqual, type SnsEnvelope } from "@/lib/aws/ses-notification";
import { verifySnsSignature } from "@/lib/aws/sns-signature";
import { AwsError } from "@/lib/aws/client";
import { readTextBody } from "@/lib/http/request";
import { RequestBodyTooLargeError } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

/** SNS messages are at most 256 KiB; the JSON envelope escapes them. */
const MAX_ENVELOPE_BYTES = 1024 * 1024;

/**
 * Amazon SNS endpoint for SES inbound mail. SNS posts JSON as text/plain.
 * Trust comes from four things: the secret token in the URL that only the subscription we created
 * knows, the SNS signature checked against Amazon's published certificate (at most 24 hours old),
 * the topic ARN matching ours, and the message itself being read from our own S3 bucket with our
 * credentials, so a forged notification cannot inject content. The object is deleted once stored,
 * so a captured notification replayed later finds nothing to deliver.
 */
export async function POST(request: Request) {
	const env = getEnv();
	const state = await getSesReceivingState(env);
	const token = new URL(request.url).searchParams.get("token") ?? "";
	if (!state || !safeEqual(token, state.token)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

	let body: string;
	try { body = await readTextBody(request, MAX_ENVELOPE_BYTES); }
	catch (error) {
		if (error instanceof RequestBodyTooLargeError) return NextResponse.json({ error: "Notification too large" }, { status: 413 });
		throw error;
	}
	let envelope: SnsEnvelope;
	try { envelope = JSON.parse(body) as SnsEnvelope; } catch { return NextResponse.json({ error: "Invalid body" }, { status: 400 }); }
	if (envelope.TopicArn !== state.topicArn) return NextResponse.json({ error: "Unknown topic" }, { status: 403 });
	if (!await verifySnsSignature(envelope)) return NextResponse.json({ error: "Invalid signature" }, { status: 403 });

	if (envelope.Type === "SubscriptionConfirmation") {
		const url = envelope.SubscribeURL ? new URL(envelope.SubscribeURL) : null;
		if (!url || url.protocol !== "https:" || !/^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) {
			return NextResponse.json({ error: "Invalid subscription URL" }, { status: 400 });
		}
		const confirmed = await fetch(url);
		return NextResponse.json({ confirmed: confirmed.ok }, { status: confirmed.ok ? 200 : 502 });
	}
	if (envelope.Type !== "Notification") return NextResponse.json({ ignored: true });

	const notification = parseSesNotification(envelope.Message ?? "");
	if (!notification) return NextResponse.json({ ignored: true });
	if (notification.bucket !== state.bucket || !notification.key.startsWith(SES_OBJECT_PREFIX)) {
		return NextResponse.json({ error: "Unexpected object" }, { status: 400 });
	}

	const config = await requireAwsConfig(env);
	if (notification.virusFailed) {
		await deleteObject(config, state.bucket, notification.key);
		return NextResponse.json({ dropped: "Message failed the virus scan" });
	}
	let raw: ArrayBuffer;
	try { raw = await getObject(config, state.bucket, notification.key); }
	catch (error) {
		// Delivered already (SNS delivers at least once) or a replay: the object went with the first delivery.
		if (error instanceof AwsError && (error.status === 404 || error.code === "NoSuchKey")) return NextResponse.json({ ignored: "Already processed" });
		throw error;
	}
	const result = await intakeProviderMail(env, { from: notification.from, recipients: notification.recipients, raw, headers: notification.headers });
	// Only after intake succeeded: a failure above returns 500 so SNS retries with the object intact.
	await deleteObject(config, state.bucket, notification.key);
	return NextResponse.json(result);
}
