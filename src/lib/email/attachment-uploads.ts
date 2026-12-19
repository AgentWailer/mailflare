import { and, eq, gt, isNull, lt, ne, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { attachmentUploads, messageAttachments } from "@/db/schema";
import { MAX_ATTACHMENT_SIZE } from "@/lib/email/attachments";
import type { AttachmentMetadata } from "@/lib/email/attachment-types";
import { LINK_FILE_MAX_COUNT, LINK_MESSAGE_MAX_BYTES } from "@/lib/email/large-file-policy";

type PendingUpload = Pick<typeof attachmentUploads.$inferSelect, "id" | "r2Key" | "uploadId">;

/**
 * Aborts the multipart uploads in storage, then removes their rows (the parts go by cascade). Returns how many
 * rows it removed: an upload whose complete went through meanwhile has none left to remove.
 */
export async function abortUploads(env: CloudflareEnv, uploads: PendingUpload[]): Promise<number> {
	if (!uploads.length) return 0;
	await Promise.allSettled(uploads.map((upload) => env.BUCKET.resumeMultipartUpload(upload.r2Key, upload.uploadId).abort()));
	const db = getDb(env);
	let removed = 0;
	for (const upload of uploads) removed += (await db.delete(attachmentUploads).where(eq(attachmentUploads.id, upload.id)).returning({ id: attachmentUploads.id })).length;
	return removed;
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
 * Files of a draft that can only go as links: stored files over the attachment cap and pending uploads.
 * Files at or under the cap are left out, since they may still be sent as attachments.
 */
async function getDraftLinkedUsage(env: CloudflareEnv, messageId: string, excludeUploadId?: string): Promise<{ bytes: number; count: number }> {
	const db = getDb(env);
	const usage = { total: sql<number>`coalesce(sum(size), 0)`, count: sql<number>`count(*)` };
	const [stored] = await db.select(usage).from(messageAttachments)
		.where(and(eq(messageAttachments.messageId, messageId), isNull(messageAttachments.trashedAt), gt(messageAttachments.size, MAX_ATTACHMENT_SIZE)));
	const [pending] = await db.select(usage).from(attachmentUploads)
		.where(and(eq(attachmentUploads.messageId, messageId), excludeUploadId ? ne(attachmentUploads.id, excludeUploadId) : undefined));
	return { bytes: Number(stored?.total ?? 0) + Number(pending?.total ?? 0), count: Number(stored?.count ?? 0) + Number(pending?.count ?? 0) };
}

/**
 * The error for a file of `size` bytes that would take the draft past the linked-file limits, or null.
 * On complete, `uploadId` is the upload being finished: it is counted once, as the new file, not as pending.
 */
export async function checkDraftLinkLimits(env: CloudflareEnv, messageId: string, size: number, uploadId?: string): Promise<string | null> {
	const usage = await getDraftLinkedUsage(env, messageId, uploadId);
	if (usage.count + 1 > LINK_FILE_MAX_COUNT) return "Too many large files on this message";
	if (usage.bytes + size > LINK_MESSAGE_MAX_BYTES) return "Linked files of this message exceed the limit";
	return null;
}

/** What the composer gets for a finished upload: the stored attachment, without its storage key. */
export function toDraftAttachment(row: Pick<typeof messageAttachments.$inferSelect, "id" | "messageId" | "filename" | "contentType" | "size">): AttachmentMetadata {
	return { id: row.id, messageId: row.messageId, filename: row.filename, type: row.contentType, size: row.size, disposition: "attachment", contentId: null };
}
