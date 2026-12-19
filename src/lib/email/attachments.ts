import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { getDb } from "@/db";
import { messageAttachments, messageLinkedFiles, messages } from "@/db/schema";
import { newId } from "@/lib/ids";
import { truncateUtf8 } from "@/lib/email/inbound-limits";
import { assessAttachmentRisk, inspectZipDirectory, locateZipDirectory, MAX_ZIP_DIRECTORY_BYTES, mayBeZip, mergeRisks } from "@/lib/email/attachment-risk";
import type { AttachmentRisk } from "@/lib/email/attachment-risk-types";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { isOthersDraft } from "@/lib/email/draft-access";
import type { SessionUser } from "@/lib/auth/types";
import type {
	AttachmentContent,
	AttachmentMetadata,
	AttachmentStorageInput,
	StoredAttachment,
} from "./attachment-types";

export const MAX_ATTACHMENT_SIZE = 25_000_000;
export const MAX_TOTAL_ATTACHMENT_SIZE = 25_000_000;
export const MAX_ATTACHMENT_COUNT = 10;

export function decodeBase64Content(content: string): ArrayBuffer {
	const binary = atob(content.replace(/\s/g, ""));
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes.buffer;
}

export function normalizeAttachmentContent(
	content: ArrayBuffer | Uint8Array | string,
	encoding?: "base64" | "utf8",
): ArrayBuffer {
	if (content instanceof ArrayBuffer) return content;
	if (content instanceof Uint8Array) {
		return content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength) as ArrayBuffer;
	}
	if (encoding === "base64") return decodeBase64Content(content);
	return new TextEncoder().encode(content).buffer;
}

const MAX_FILENAME_BYTES = 180;

export function sanitizeFilename(filename: string): string {
	// Control and bidi characters are dropped so a name cannot reorder or hide its extension.
	 
	const normalized = filename.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().replace(/[/\\]/g, "_");
	if (!normalized || /^\.+$/.test(normalized)) return "attachment";
	if (new TextEncoder().encode(normalized).byteLength <= MAX_FILENAME_BYTES) return normalized;
	// Keep a short extension so the file type survives truncation.
	const extension = normalized.match(/\.[A-Za-z0-9]{1,10}$/)?.[0] ?? "";
	return `${truncateUtf8(normalized.slice(0, normalized.length - extension.length), MAX_FILENAME_BYTES - extension.length)}${extension}`;
}

function attachmentSize(content: ArrayBuffer | Blob): number {
	return content instanceof Blob ? content.size : content.byteLength;
}

export function validateAttachments(attachments: AttachmentStorageInput[]): void {
	if (attachments.length > MAX_ATTACHMENT_COUNT) {
		throw new Error(`A message can include at most ${MAX_ATTACHMENT_COUNT} attachments`);
	}

	let totalSize = 0;
	for (const attachment of attachments) {
		const size = attachmentSize(attachment.content);
		if (size > MAX_ATTACHMENT_SIZE) {
			throw new Error(`${attachment.filename} exceeds the 25 MB attachment limit`);
		}
		totalSize += size;
	}

	if (totalSize > MAX_TOTAL_ATTACHMENT_SIZE) {
		throw new Error("Attachments exceed the 25 MB total limit");
	}
}

export async function storeMessageAttachments(
	env: CloudflareEnv,
	messageId: string,
	attachments: AttachmentStorageInput[],
	options?: { validate?: boolean; persist?: boolean },
): Promise<StoredAttachment[]> {
	if (options?.validate !== false) validateAttachments(attachments);
	const db = getDb(env);
	const stored: StoredAttachment[] = [];

	try {
		for (const attachment of attachments) {
			const size = attachmentSize(attachment.content);
			const id = newId("att");
			const filename = sanitizeFilename(attachment.filename);
			const r2Key = `attachments/${messageId}/${id}/${filename}`;
			const disposition = attachment.disposition ?? "attachment";

			await env.BUCKET.put(r2Key, attachment.content, {
				httpMetadata: { contentType: attachment.type },
				customMetadata: { filename, messageId },
			});
			stored.push({
				id,
				messageId,
				filename,
				type: attachment.type,
				size,
				disposition,
				contentId: attachment.contentId ?? null,
				r2Key,
			});
			if (options?.persist !== false) await db.insert(messageAttachments).values({
				id,
				messageId,
				filename,
				contentType: attachment.type,
				size,
				disposition,
				contentId: attachment.contentId ?? null,
				r2Key,
			});
		}
	} catch (error) {
		await cleanupStoredAttachments(env, stored);
		throw error;
	}

	return stored;
}

/** Remove only files created by an interrupted copy/upload, never source objects. */
export async function cleanupStoredAttachments(env: CloudflareEnv, stored: StoredAttachment[]) {
	if (!stored.length) return;
	await getDb(env).delete(messageAttachments).where(inArray(messageAttachments.id, stored.map(file => file.id)));
	await Promise.allSettled(stored.map(file => env.BUCKET.delete(file.r2Key)));
}

/** A lost batch response may hide a committed edit. Never remove published files. */
export async function cleanupUnpublishedAttachments(env: CloudflareEnv, stored: StoredAttachment[]) {
	if (!stored.length) return;
	let published: { id: string }[];
	try { published = await getDb(env).select({ id: messageAttachments.id }).from(messageAttachments).where(inArray(messageAttachments.id, stored.map(file => file.id))); }
	catch { return; } // Retaining an orphan is safer than deleting a possibly committed file.
	const ids = new Set(published.map(file => file.id));
	await Promise.allSettled(stored.filter(file => !ids.has(file.id)).map(file => env.BUCKET.delete(file.r2Key)));
}

export class MissingAttachmentError extends Error {
	constructor(readonly filename: string) { super(`Attachment unavailable: ${filename}. Retry or attach the file again before sending.`); this.name = "MissingAttachmentError"; }
}

/**
 * Carry a message's attachments over to another message (a forward draft). Attached files are copied:
 * R2 keys are unique per row, so deleting the draft never touches the original. Files that can only go as a
 * link (rows marked "link", rows over the attachment cap such as a draft's upload, and the files the source
 * references itself) are referenced, never copied or read: they stay owned by their original message, and
 * deleting it removes the reference by cascade.
 */
export async function copyMessageAttachments(
	env: CloudflareEnv,
	fromMessageId: string,
	toMessageId: string,
): Promise<AttachmentMetadata[]> {
	const db = getDb(env);
	const rows = await db.select().from(messageAttachments).where(and(eq(messageAttachments.messageId, fromMessageId), isNull(messageAttachments.trashedAt)));
	const isReference = (row: typeof messageAttachments.$inferSelect) => row.delivery === "link" || row.size > MAX_ATTACHMENT_SIZE;
	const linked = [...rows.filter(isReference), ...await selectReferencedRows(env, fromMessageId)];
	const copied: StoredAttachment[] = [];
	try {
		for (const row of rows) {
			if (isReference(row)) continue;
			const object = await env.BUCKET.get(row.r2Key);
			if (!object) throw new MissingAttachmentError(row.filename);
			const id = newId("att");
			const r2Key = `attachments/${toMessageId}/${id}/${sanitizeFilename(row.filename)}`;
			await env.BUCKET.put(r2Key, object.body, {
				httpMetadata: { contentType: row.contentType },
				customMetadata: { filename: row.filename, messageId: toMessageId },
			});
			copied.push({ id, messageId: toMessageId, filename: row.filename, type: row.contentType,
				size: row.size, disposition: row.disposition as "attachment" | "inline", contentId: row.contentId, r2Key });
			await db.insert(messageAttachments).values({ id, messageId: toMessageId, filename: row.filename,
				contentType: row.contentType, size: row.size, disposition: row.disposition, contentId: row.contentId, r2Key });
		}
		// Last, so a failed copy above leaves no reference behind.
		if (linked.length) {
			await db.insert(messageLinkedFiles).values(linked.map(row => ({ messageId: toMessageId, attachmentId: row.id }))).onConflictDoNothing();
		}
	} catch (error) {
		await cleanupStoredAttachments(env, copied);
		throw error;
	}
	return [
		...copied.map(file => ({ id: file.id, messageId: file.messageId, filename: file.filename, type: file.type, size: file.size, disposition: file.disposition, contentId: file.contentId })),
		...linked.map(row => toReferencedAttachment(toMessageId, row)),
	];
}

/** A file a message references without owning it, as the draft lists it. */
function toReferencedAttachment(messageId: string, row: typeof messageAttachments.$inferSelect): AttachmentMetadata {
	return { id: row.id, messageId, filename: row.filename, type: row.contentType, size: row.size,
		disposition: row.disposition as "attachment" | "inline", contentId: row.contentId, linked: true, sourceMessageId: row.messageId };
}

/** The files a message references (a forward's linked files), with the message that owns each. */
export async function listReferencedAttachments(env: CloudflareEnv, messageId: string): Promise<AttachmentMetadata[]> {
	return (await selectReferencedRows(env, messageId)).map(row => toReferencedAttachment(messageId, row));
}

async function selectReferencedRows(env: CloudflareEnv, messageId: string) {
	const rows = await getDb(env).select({ file: messageAttachments }).from(messageLinkedFiles)
		.innerJoin(messageAttachments, eq(messageLinkedFiles.attachmentId, messageAttachments.id))
		.where(and(eq(messageLinkedFiles.messageId, messageId), isNull(messageAttachments.trashedAt)))
		.orderBy(messageLinkedFiles.createdAt, messageAttachments.id);
	return rows.map(({ file }) => file);
}

/**
 * Drop one reference from a message; the referenced file and its original message stay. False when there is none.
 * A "pending" reference (a send of the draft holds the file) is never removed here, in the same statement that
 * deletes, so a send that publishes its hold after the caller checked for one still keeps it.
 */
export async function removeLinkedReference(env: CloudflareEnv, messageId: string, attachmentId: string): Promise<boolean> {
	const removed = await getDb(env).delete(messageLinkedFiles)
		.where(and(eq(messageLinkedFiles.messageId, messageId), eq(messageLinkedFiles.attachmentId, attachmentId), ne(messageLinkedFiles.kind, "pending")))
		.returning({ attachmentId: messageLinkedFiles.attachmentId });
	return removed.length > 0;
}

/** Whether a send of this draft holds the file through a "pending" reference. */
export async function isHeldReference(env: CloudflareEnv, messageId: string, attachmentId: string): Promise<boolean> {
	const [row] = await getDb(env).select({ id: messageLinkedFiles.attachmentId }).from(messageLinkedFiles)
		.where(and(eq(messageLinkedFiles.messageId, messageId), eq(messageLinkedFiles.attachmentId, attachmentId), eq(messageLinkedFiles.kind, "pending"))).limit(1);
	return Boolean(row);
}

/**
 * A message's files for the send path: `contents` with their bytes, `linked` as ids of the rows that go as
 * a download link and are never read. Rows already marked "link" are linked; of the rest, the largest that
 * fit are read, keeping the bytes in memory at or under `budgetBytes` (the 25 MB total by default) and at
 * most `maxCount` files (the attachment count, 10, by default). A file over the 25 MB per-file cap, or one
 * that would pass the budget or the count, is linked. `contents` keeps row order.
 */
export async function loadMessageAttachmentContents(
	env: CloudflareEnv,
	messageId: string,
	options?: { budgetBytes?: number; maxCount?: number },
): Promise<{ contents: AttachmentContent[]; linked: string[] }> {
	const db = getDb(env);
	const rows = await db.select().from(messageAttachments).where(and(eq(messageAttachments.messageId, messageId), isNull(messageAttachments.trashedAt)));
	const budget = Math.min(MAX_TOTAL_ATTACHMENT_SIZE, Math.max(0, options?.budgetBytes ?? MAX_TOTAL_ATTACHMENT_SIZE));
	const maxCount = Math.min(MAX_ATTACHMENT_COUNT, Math.max(0, options?.maxCount ?? MAX_ATTACHMENT_COUNT));
	const linked = new Set<string>();
	let planned = 0, count = 0;
	for (const row of [...rows].sort((a, b) => b.size - a.size)) {
		if (row.delivery === "link" || row.size > MAX_ATTACHMENT_SIZE || planned + row.size > budget || count >= maxCount) linked.add(row.id);
		else { planned += row.size; count += 1; }
	}
	const contents: AttachmentContent[] = [];
	let bytes = 0;
	for (const row of rows) {
		if (linked.has(row.id)) continue;
		const object = await env.BUCKET.get(row.r2Key);
		if (!object) throw new MissingAttachmentError(row.filename);
		// The row decided what is read; an object larger than its row must not slip past the budget.
		if (object.size > MAX_ATTACHMENT_SIZE || bytes + object.size > budget) throw new Error("Attachments exceed the supported send size limit");
		const content = await object.arrayBuffer();
		bytes += content.byteLength;
		if (bytes > budget || content.byteLength > MAX_ATTACHMENT_SIZE) throw new Error("Attachments exceed the supported send size limit");
		contents.push({
			storageId: row.id,
			filename: row.filename,
			type: row.contentType,
			content,
			disposition: row.disposition as "attachment" | "inline",
			contentId: row.contentId,
		});
	}
	return { contents, linked: rows.filter((row) => linked.has(row.id)).map((row) => row.id) };
}

/** Attachment ids a message references without owning them (a forward's linked files), leaving out trashed files. */
export async function listLinkedReferenceIds(env: CloudflareEnv, messageId: string): Promise<string[]> {
	const rows = await getDb(env).select({ attachmentId: messageLinkedFiles.attachmentId }).from(messageLinkedFiles)
		.innerJoin(messageAttachments, eq(messageLinkedFiles.attachmentId, messageAttachments.id))
		.where(and(eq(messageLinkedFiles.messageId, messageId), isNull(messageAttachments.trashedAt)));
	return rows.map((row) => row.attachmentId);
}

/**
 * Remove one attachment (row and object). Returns false when it is not on that message. The row is claimed and
 * removed in one statement before its object goes, so a row a send moved to its message meanwhile keeps its object.
 */
export async function deleteMessageAttachment(
	env: CloudflareEnv,
	messageId: string,
	attachmentId: string,
): Promise<boolean> {
	const [row] = await getDb(env)
		.delete(messageAttachments)
		.where(and(eq(messageAttachments.id, attachmentId), eq(messageAttachments.messageId, messageId)))
		.returning({ r2Key: messageAttachments.r2Key });
	if (!row) return false;
	await env.BUCKET.delete(row.r2Key);
	return true;
}

export async function listMessageAttachments(
	env: CloudflareEnv,
	messageId: string,
): Promise<AttachmentMetadata[]> {
	const db = getDb(env);
	const rows = await db
		.select()
		.from(messageAttachments)
		.where(and(eq(messageAttachments.messageId, messageId), isNull(messageAttachments.trashedAt)));

	return rows.map((attachment) => {
		// Judged from the name and type only; a ZIP's contents are read when it is opened or downloaded.
		const risk = assessAttachmentRisk({ filename: attachment.filename, type: attachment.contentType });
		return {
			id: attachment.id,
			messageId: attachment.messageId,
			filename: attachment.filename,
			type: attachment.contentType,
			size: attachment.size,
			disposition: attachment.disposition as "attachment" | "inline",
			contentId: attachment.contentId,
			...(risk.level === "ok" ? {} : { risk }),
		};
	});
}

/** The longest end-of-central-directory record: 22 bytes plus a comment of up to 65,535. */
const ZIP_TAIL_BYTES = 65_557;

/**
 * Name-based risk plus, for a ZIP, the names inside it, read with two bounded range requests and never
 * extracted. Used before a download and when the reader opens an archive.
 */
export async function assessStoredAttachment(env: Pick<CloudflareEnv, "BUCKET">, attachment: { filename: string; contentType: string; size: number; r2Key: string }): Promise<AttachmentRisk> {
	const byName = assessAttachmentRisk({ filename: attachment.filename, type: attachment.contentType });
	if (!mayBeZip({ filename: attachment.filename, type: attachment.contentType }) || attachment.size < 22) return byName;
	try {
		const tailObject = await env.BUCKET.get(attachment.r2Key, { range: { suffix: Math.min(attachment.size, ZIP_TAIL_BYTES) } });
		if (!tailObject) return byName;
		const end = locateZipDirectory(new Uint8Array(await tailObject.arrayBuffer()));
		// Not a ZIP after all: the name already says what there is to say.
		if (!end) return byName;
		let directory: Uint8Array | null = null;
		if (end.size > 0 && end.size <= MAX_ZIP_DIRECTORY_BYTES && end.offset + end.size <= attachment.size) {
			const object = await env.BUCKET.get(attachment.r2Key, { range: { offset: end.offset, length: end.size } });
			if (object) directory = new Uint8Array(await object.arrayBuffer());
		}
		return mergeRisks(byName, inspectZipDirectory(end, directory));
	} catch {
		return mergeRisks(byName, { level: "warning", reasons: [{ code: "archive-unchecked" }] });
	}
}

export async function getAttachmentForUser(
	env: CloudflareEnv,
	user: SessionUser,
	messageId: string,
	attachmentId: string,
) {
	const db = getDb(env);
	const [message] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!message || isOthersDraft(message, user.id)) return null;

	if (message.mailboxId) {
		const access = await getMailboxAccessLevel(db, user, message.mailboxId);
		if (!access?.canRead) return null;
	} else if (message.userId !== user.id) {
		return null;
	}

	const [attachment] = await db
		.select()
		.from(messageAttachments)
		.where(
			and(
				eq(messageAttachments.id, attachmentId),
				eq(messageAttachments.messageId, messageId),
				isNull(messageAttachments.trashedAt),
			),
		)
		.limit(1);
	if (!attachment) return null;

	const object = await env.BUCKET.get(attachment.r2Key);
	if (!object) return null;
	return { attachment, object };
}
