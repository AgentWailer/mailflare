import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { appMfaVerifySchema } from "@/lib/validators";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { readJsonBody } from "@/lib/http/request";
import { RequestBodyTooLargeError } from "@/lib/http/errors";
import { recordAuthActivity } from "@/lib/auth/activity";
import { secondFactorFailureResponse, verifyLoginChallengeCode } from "@/lib/auth/second-factor";
import { finishAppSignIn, isAppSignInAllowed } from "@/lib/auth/device-session";

/** Second step of an app sign-in: a challenge plus a TOTP or recovery code for a device session. */
export async function POST(request: Request) {
	const env = getEnv();
	let body: unknown;
	try {
		body = await readJsonBody(request, 16 * 1024);
	} catch (error) {
		const status = error instanceof RequestBodyTooLargeError ? 413 : 400;
		return NextResponse.json({ error: "Invalid request" }, { status });
	}
	const parsed = appMfaVerifySchema.safeParse(body);
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}
	if (!(await allowLoginAttempt(env, request))) {
		return NextResponse.json({ error: "Too many attempts. Try again shortly." }, { status: 429, headers: { "Retry-After": "60" } });
	}
	if (!(await isAppSignInAllowed(env, request))) {
		return NextResponse.json({ error: "App sign-in requires Cloudflare Access" }, { status: 403 });
	}

	const verified = await verifyLoginChallengeCode(env, parsed.data.challengeToken, parsed.data.code);
	if (!verified.ok) return secondFactorFailureResponse(verified);
	const { user, method } = verified;
	const result = await finishAppSignIn(env, user, parsed.data.deviceName, request);
	await recordAuthActivity(env, { action: "auth.mfa_verified", userId: user.id, request });
	return NextResponse.json({ ok: true, ...result, method }, { headers: { "Cache-Control": "no-store" } });
}
