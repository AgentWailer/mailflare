import { and, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { mailboxes, messageAttachments, messages, sharedLinkFiles, sharedLinks } from "@/db/schema";
import { getEmailAddress } from "@/lib/email/address";
import { newId } from "@/lib/ids";
import { newLinkToken, sharedLinkUrl } from "./shared-links-utils";
import type { EnsureSharedLinkInput, ResolvedSharedLink, SharedLinkSummary } from "./shared-links-types";

type LinkEnv = Pick<CloudflareEnv, "DB">;

/** A message serves links while it is out of trash and spam and its mailbox is enabled. */
const servable = and(ne(messages.status, "trash"), ne(messages.status, "spam"), eq(mailboxes.disabled, false));

/** The message's one link, created on the first call; later calls keep its token and expiry and only add files. */
export async function ensureSharedLink(env: LinkEnv, { messageId, userId, attachmentIds, expiryDays }: EnsureSharedLinkInput): Promise<{ token: string; expiresAt: Date }> {
	const db = getDb(env);
	await db.insert(sharedLinks).values({
		id: newId("link"),
		token: newLinkToken(),
		messageId,
		createdBy: userId,
		expiresAt: new Date(Date.now() + expiryDays * 24 * 60 * 60_000),
	}).onConflictDoNothing({ target: sharedLinks.messageId });
	const [link] = await db.select({ id: sharedLinks.id, token: sharedLinks.token, expiresAt: sharedLinks.expiresAt })
		.from(sharedLinks).where(eq(sharedLinks.messageId, messageId)).limit(1);
	if (!link) throw new Error("Could not create a download link");
	const unique = [...new Set(attachmentIds)];
	if (unique.length) {
		await db.insert(sharedLinkFiles).values(unique.map((attachmentId) => ({ linkId: link.id, attachmentId }))).onConflictDoNothing();
	}
	return { token: link.token, expiresAt: link.expiresAt };
}

/**
 * The link and the files it may serve, or null when the token is unknown, expired or revoked, or its
 * message is in trash or spam or in a disabled mailbox. A file is left out while it is trashed or while
 * the message that owns it (the original, for a forward) is not servable.
 */
export async function resolveSharedLink(env: LinkEnv, token: string): Promise<ResolvedSharedLink | null> {
	const db = getDb(env);
	const [row] = await db.select({ link: sharedLinks, fromAddr: messages.fromAddr })
		.from(sharedLinks)
		.innerJoin(messages, eq(sharedLinks.messageId, messages.id))
		.innerJoin(mailboxes, eq(messages.mailboxId, mailboxes.id))
		.where(and(eq(sharedLinks.token, token), isNull(sharedLinks.revokedAt), gt(sharedLinks.expiresAt, new Date()), servable))
		.limit(1);
	if (!row) return null;
	const files = await db.select({
		attachmentId: messageAttachments.id,
		filename: messageAttachments.filename,
		size: messageAttachments.size,
		contentType: messageAttachments.contentType,
		r2Key: messageAttachments.r2Key,
		downloadCount: sharedLinkFiles.downloadCount,
	})
		.from(sharedLinkFiles)
		.innerJoin(messageAttachments, eq(sharedLinkFiles.attachmentId, messageAttachments.id))
		.innerJoin(messages, eq(messageAttachments.messageId, messages.id))
		.innerJoin(mailboxes, eq(messages.mailboxId, mailboxes.id))
		.where(and(eq(sharedLinkFiles.linkId, row.link.id), isNull(messageAttachments.trashedAt), servable))
		.orderBy(messageAttachments.createdAt, messageAttachments.id);
	return { link: row.link, files, senderAddress: getEmailAddress(row.fromAddr) };
}

/** Ends the message's link. False when there is none or it was already ended. */
export async function revokeSharedLink(env: LinkEnv, messageId: string): Promise<boolean> {
	const revoked = await getDb(env).update(sharedLinks).set({ revokedAt: new Date() })
		.where(and(eq(sharedLinks.messageId, messageId), isNull(sharedLinks.revokedAt)))
		.returning({ id: sharedLinks.id });
	return revoked.length > 0;
}

export async function recordDownload(env: LinkEnv, linkId: string, attachmentId: string): Promise<void> {
	await getDb(env).update(sharedLinkFiles)
		.set({ downloadCount: sql`${sharedLinkFiles.downloadCount} + 1`, lastDownloadedAt: new Date() })
		.where(and(eq(sharedLinkFiles.linkId, linkId), eq(sharedLinkFiles.attachmentId, attachmentId)));
}

/** What the sender's view shows about a message's link, whatever its state; null without a link. */
export async function getSharedLinkSummary(env: LinkEnv, messageId: string, origin: string): Promise<SharedLinkSummary | null> {
	const db = getDb(env);
	const [link] = await db.select().from(sharedLinks).where(eq(sharedLinks.messageId, messageId)).limit(1);
	if (!link) return null;
	const files = await db.select({
		attachmentId: messageAttachments.id,
		filename: messageAttachments.filename,
		size: messageAttachments.size,
		downloadCount: sharedLinkFiles.downloadCount,
	})
		.from(sharedLinkFiles)
		.innerJoin(messageAttachments, eq(sharedLinkFiles.attachmentId, messageAttachments.id))
		.where(and(eq(sharedLinkFiles.linkId, link.id), isNull(messageAttachments.trashedAt)))
		.orderBy(messageAttachments.createdAt, messageAttachments.id);
	return { url: sharedLinkUrl(origin, link.token), expiresAt: link.expiresAt, revokedAt: link.revokedAt, files };
}
