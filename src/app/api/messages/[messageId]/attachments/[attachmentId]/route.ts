import { getInlineContentType, getMimeEssence } from "@/lib/http/content-type";
import { resolveAttachmentContentType } from "@/lib/email/attachment-preview";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { assessStoredAttachment, getAttachmentForUser } from "@/lib/email/attachments";
import { getExplicitSessionToken } from "@/lib/auth/session-header";
import { isWalletPass, WALLET_PASS_CONTENT_TYPE } from "@/lib/email/wallet-pass";
import type { AttachmentRouteParams } from "./types";
import {
	getAttachmentContentDisposition,
	isPreviewableAttachmentType,
} from "./utils";

export async function GET(request: Request, { params }: AttachmentRouteParams) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return new Response("Unauthorized", { status: 401 });

	const { attachmentId, messageId } = await params;
	const result = await getAttachmentForUser(env, user, messageId, attachmentId);
	if (!result) return new Response("Not found", { status: 404 });

	const { attachment, object } = result;
	const url = new URL(request.url);
	const previewRequested = url.searchParams.get("preview") === "1";
	const downloadRequested = url.searchParams.get("download") === "1";
	const contentType = resolveAttachmentContentType(attachment.contentType, attachment.filename);
	const wallet = isWalletPass(attachment.contentType, attachment.filename);
	const nativeOpenRequested = wallet && url.searchParams.get("open") === "1";
	const safeType = getInlineContentType(contentType);
	const inline =
		!downloadRequested &&
		(nativeOpenRequested || (safeType !== null && (attachment.disposition === "inline" ||
			(previewRequested && isPreviewableAttachmentType(safeType)))));
	// Programs, macro documents and disguised names are handed to a browser only after the reader has shown why
	// and the user has agreed, so a link in a message cannot start the download in one click. The installed app
	// authenticates with its own header, which a link cannot supply, and opens files in a viewer of its own.
	const riskRequested = url.searchParams.get("risk") === "1";
	// Opening a Wallet pass hands the file to the system like a download, so it is held the same way.
	const gated = (!inline || nativeOpenRequested) && !getExplicitSessionToken(request) && url.searchParams.get("acknowledge") !== "1";
	if (riskRequested || gated) {
		const risk = await assessStoredAttachment(env, attachment);
		if (riskRequested || risk.level !== "ok") {
			await object.body.cancel().catch(() => undefined);
			if (riskRequested) return Response.json(risk, { headers: { "Cache-Control": "private, no-store" } });
			return Response.json({ error: "This file is flagged. Review the warning before downloading it.", risk }, { status: 409, headers: { "Cache-Control": "private, no-store" } });
		}
	}
	const headers = new Headers();
	object.writeHttpMetadata(headers);
	headers.set("Content-Type", wallet ? WALLET_PASS_CONTENT_TYPE : (safeType ?? getMimeEssence(contentType) ?? "application/octet-stream"));
	headers.set("Content-Length", String(attachment.size));
	headers.set("Content-Disposition", getAttachmentContentDisposition(attachment.filename, inline));
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set(
		"Content-Security-Policy",
		"default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'unsafe-inline'; sandbox",
	);
	// Every download must recheck the current session and mailbox grant, including
	// after logout or account switching in a shared browser.
	headers.set("Cache-Control", "private, no-store");

	return new Response(object.body, { headers });
}
