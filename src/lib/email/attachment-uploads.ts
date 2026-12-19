import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { attachmentUploads, messageAttachments } from "@/db/schema";
import { MAX_ATTACHMENT_SIZE } from "@/lib/email/attachments";
import type { AttachmentMetadata } from "@/lib/email/attachment-types";

type PendingUpload = Pick<typeof attachmentUploads.$inferSelect, "id" | "r2Key" | "uploadId">;

/** Aborts the multipart uploads in storage, then removes their rows (the parts go by cascade). */
export async function abortUploads(env: CloudflareEnv, uploads: PendingUpload[]): Promise<void> {
	if (!uploads.length) return;
	await Promise.allSettled(uploads.map((upload) => env.BUCKET.resumeMultipartUpload(upload.r2Key, upload.uploadId).abort()));
	const db = getDb(env);
	for (const upload of uploads) await db.delete(attachmentUploads).where(eq(attachmentUploads.id, upload.id));
}

/** The uploads still pending for a message, to abort before its row (and theirs, by cascade) is deleted. */
export async function listMessageUploads(env: CloudflareEnv, messageId: string): Promise<PendingUpload[]> {
	return getDb(env).select({ id: attachmentUploads.id, r2Key: attachmentUploads.r2Key, uploadId: attachmentUploads.uploadId }).from(attachmentUploads).where(eq(attachmentUploads.messageId, messageId));
}

export async function abortMessageUploads(env: CloudflareEnv, messageId: string): Promise<void> {
	await abortUploads(env, await listMessageUploads(env, messageId));
}

/** Aborts uploads nobody has touched since `olderThan` and returns how many there were. */
export async function abortAbandonedUploads(env: CloudflareEnv, olderThan: Date): Promise<number> {
	const db = getDb(env);
	let count = 0;
	for (;;) {
		const batch = await db.select({ id: attachmentUploads.id, r2Key: attachmentUploads.r2Key, uploadId: attachmentUploads.uploadId }).from(attachmentUploads).where(lt(attachmentUploads.updatedAt, olderThan)).limit(50);
		if (!batch.length) return count;
		await abortUploads(env, batch);
		count += batch.length;
	}
}

/**
 * Bytes of a draft that can only go as links: stored files over the attachment cap and pending uploads.
 * Files at or under the cap are left out, since they may still be sent as attachments.
 */
export async function getDraftLinkedBytes(env: CloudflareEnv, messageId: string): Promise<number> {
	const db = getDb(env);
	const [stored] = await db.select({ total: sql<number>`coalesce(sum(${messageAttachments.size}), 0)` }).from(messageAttachments)
		.where(and(eq(messageAttachments.messageId, messageId), isNull(messageAttachments.trashedAt), gt(messageAttachments.size, MAX_ATTACHMENT_SIZE)));
	const [pending] = await db.select({ total: sql<number>`coalesce(sum(${attachmentUploads.size}), 0)` }).from(attachmentUploads).where(eq(attachmentUploads.messageId, messageId));
	return Number(stored?.total ?? 0) + Number(pending?.total ?? 0);
}

/** What the composer gets for a finished upload: the stored attachment, without its storage key. */
export function toDraftAttachment(row: Pick<typeof messageAttachments.$inferSelect, "id" | "messageId" | "filename" | "contentType" | "size">): AttachmentMetadata {
	return { id: row.id, messageId: row.messageId, filename: row.filename, type: row.contentType, size: row.size, disposition: "attachment", contentId: null };
}
