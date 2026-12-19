import { and, eq, exists, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { mailboxes, messageAttachments, messageLinkedFiles, messages, sharedLinkFiles, sharedLinks } from "@/db/schema";
import { getEmailAddress } from "@/lib/email/address";
import { assessAttachmentRisk } from "@/lib/email/attachment-risk";
import { newId } from "@/lib/ids";
import { getFilesOrigin } from "./large-file-policy";
import { newLinkToken, normalizeExpiryDays, sharedLinkUrl } from "./shared-links-utils";
import type { EnsureSharedLinkInput, ResolvedSharedLink, SharedLinkSummary } from "./shared-links-types";

type LinkEnv = Pick<CloudflareEnv, "DB">;

/** A message serves links while it is out of trash and spam and its mailbox is enabled. */
const servable = and(ne(messages.status, "trash"), ne(messages.status, "spam"), eq(mailboxes.disabled, false));

/** An attachment belongs to a message's link only if the message owns it or references it (a forward's linked file). */
function belongsToMessage(env: LinkEnv, messageId: string) {
	const referenced = getDb(env).select({ one: sql`1` }).from(messageLinkedFiles)
		.where(and(eq(messageLinkedFiles.messageId, messageId), eq(messageLinkedFiles.attachmentId, messageAttachments.id)));
	return or(eq(messageAttachments.messageId, messageId), exists(referenced));
}

/**
 * The message's one link, created on the first call; later calls keep its token and expiry and only add files.
 * Only files the message owns or references are added; expiryDays outside 7/30/90 becomes 30.
 */
export async function ensureSharedLink(env: LinkEnv, { messageId, userId, attachmentIds, expiryDays }: EnsureSharedLinkInput): Promise<{ token: string; expiresAt: Date }> {
	const db = getDb(env);
	await db.insert(sharedLinks).values({
		id: newId("link"),
		token: newLinkToken(),
		messageId,
		createdBy: userId,
		expiresAt: new Date(Date.now() + normalizeExpiryDays(expiryDays) * 24 * 60 * 60_000),
	}).onConflictDoNothing({ target: sharedLinks.messageId });
	const [link] = await db.select({ id: sharedLinks.id, token: sharedLinks.token, expiresAt: sharedLinks.expiresAt })
		.from(sharedLinks).where(eq(sharedLinks.messageId, messageId)).limit(1);
	if (!link) throw new Error("Could not create a download link");
	const requested = [...new Set(attachmentIds)];
	const allowed = requested.length
		? await db.select({ id: messageAttachments.id }).from(messageAttachments)
			.where(and(inArray(messageAttachments.id, requested), belongsToMessage(env, messageId)))
		: [];
	if (allowed.length) {
		await db.insert(sharedLinkFiles).values(allowed.map(({ id }) => ({ linkId: link.id, attachmentId: id }))).onConflictDoNothing();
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
		.where(and(eq(sharedLinkFiles.linkId, row.link.id), isNull(messageAttachments.trashedAt), belongsToMessage(env, row.link.messageId), servable))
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
	return (await getSharedLinkSummaries(env, [messageId], origin)).get(messageId) ?? null;
}

/**
 * The summaries of several messages' links in two queries per 80 messages, keyed by message id; messages
 * without a link are absent. Each file names the message that owns it, which for a forward is the original.
 */
export async function getSharedLinkSummaries(env: LinkEnv, messageIds: string[], origin: string): Promise<Map<string, SharedLinkSummary>> {
	const db = getDb(env);
	const summaries = new Map<string, SharedLinkSummary>();
	const ids = [...new Set(messageIds)];
	for (let offset = 0; offset < ids.length; offset += 80) {
		const links = await db.select().from(sharedLinks).where(inArray(sharedLinks.messageId, ids.slice(offset, offset + 80)));
		if (!links.length) continue;
		const files = await db.select({
			linkId: sharedLinkFiles.linkId,
			attachmentId: messageAttachments.id,
			messageId: messageAttachments.messageId,
			filename: messageAttachments.filename,
			type: messageAttachments.contentType,
			size: messageAttachments.size,
			downloadCount: sharedLinkFiles.downloadCount,
		})
			.from(sharedLinkFiles)
			.innerJoin(messageAttachments, eq(sharedLinkFiles.attachmentId, messageAttachments.id))
			.where(and(inArray(sharedLinkFiles.linkId, links.map(link => link.id)), isNull(messageAttachments.trashedAt)))
			.orderBy(messageAttachments.createdAt, messageAttachments.id);
		for (const link of links) {
			summaries.set(link.messageId, {
				url: sharedLinkUrl(origin, link.token),
				expiresAt: link.expiresAt,
				revokedAt: link.revokedAt,
				files: files.filter(file => file.linkId === link.id).map(file => {
					// Judged from the name and type, as the attachment list does; an archive's contents are read when it is opened.
					const risk = assessAttachmentRisk({ filename: file.filename, type: file.type });
					return { attachmentId: file.attachmentId, messageId: file.messageId, filename: file.filename, type: file.type, size: file.size,
						downloadCount: file.downloadCount, ...(risk.level === "ok" ? {} : { risk }) };
				}),
			});
		}
	}
	return summaries;
}

/** The reader payload's `sharedLink` field: present only for an outbound message that has a link while links are on. */
export async function sharedLinkFieldFor(env: LinkEnv & Pick<CloudflareEnv, "FILES_ORIGIN">, message: { id: string; direction: string }): Promise<{ sharedLink?: SharedLinkSummary }> {
	const origin = getFilesOrigin(env);
	if (!origin || message.direction !== "outbound") return {};
	const sharedLink = await getSharedLinkSummary(env, message.id, origin);
	return sharedLink ? { sharedLink } : {};
}
