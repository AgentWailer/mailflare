import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { messageAttachments } from "@/db/schema";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { assessStoredAttachment, getAttachmentForUser } from "@/lib/email/attachments";
import { getInlineContentType } from "@/lib/http/content-type";
import { streamDriveFile } from "@/lib/drive/content";
import type { DriveRow } from "@/lib/drive/types";
import type { DriveItemParams } from "../../../items/[id]/types";

/** Streams an email attachment for the Drive preview, with range support and a CSP that lets PDFs render. */
export async function GET(request: Request, { params }: DriveItemParams) {
	const { id } = await params;
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const [row] = await getDb(env).select({ messageId: messageAttachments.messageId }).from(messageAttachments).where(eq(messageAttachments.id, id)).limit(1);
	const result = row ? await getAttachmentForUser(env, user, row.messageId, id) : null;
	if (!result) return new Response("Not found", { status: 404 });
	const { attachment, object } = result;
	await object.body.cancel().catch(() => undefined);
	const url = new URL(request.url);
	const download = url.searchParams.get("download") === "1";
	// The same rule as the reader's attachment route: a flagged file leaves as a download only once agreed to.
	if ((download || getInlineContentType(attachment.contentType) === null) && url.searchParams.get("acknowledge") !== "1") {
		const risk = await assessStoredAttachment(env, attachment);
		if (risk.level !== "ok") return Response.json({ error: "This file is flagged. Review the warning before downloading it.", risk }, { status: 409, headers: { "Cache-Control": "private, no-store" } });
	}
	const file: DriveRow = { id: attachment.id, ownerId: row.messageId, parentId: null, kind: "file", name: attachment.filename, r2Key: attachment.r2Key, size: attachment.size, contentType: attachment.contentType, uploadId: null, uploadPartSize: null, uploadFingerprint: null, linkToken: null, trashedAt: null, createdAt: attachment.createdAt, updatedAt: attachment.createdAt };
	return streamDriveFile(env, request, file, download);
}
