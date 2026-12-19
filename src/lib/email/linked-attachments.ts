import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { messageAttachments, messageLinkedFiles, messages, sharedLinks } from "@/db/schema";
import type { AttachmentContent } from "./attachment-types";
import { getFilesOrigin } from "./large-file-policy";
import { ensureSharedLink } from "./shared-links";
import { normalizeExpiryDays, sharedLinkUrl } from "./shared-links-utils";
import { buildLinkBlock, insertLinkBlock, toLinkLocale, type LinkLocale } from "./link-block-utils";
import { CLOUDFLARE_MESSAGE_LIMIT_BYTES, planCloudflareAttachments } from "./linked-attachments-utils";

/** Length of a link token: 32 bytes as base64url without padding. */
const LINK_TOKEN_LENGTH = 43;

export class LinksUnavailableError extends Error {
	constructor() { super("Download links are unavailable: FILES_ORIGIN is not configured"); this.name = "LinksUnavailableError"; }
}

export type PrepareLinkedInput = {
	messageId: string;
	userId: string;
	attachments: AttachmentContent[];
	html?: string;
	text?: string;
	subject: string;
	headers: Record<string, string>;
	expiryDays?: number;
	locale?: LinkLocale;
};

/**
 * The files a message delivers as a link: rows it owns marked "link", and the files it references
 * (a forward's). Only metadata is read here, never an object.
 */
async function listLinkedFiles(env: CloudflareEnv, messageId: string): Promise<{ id: string; filename: string; size: number }[]> {
	const db = getDb(env);
	const columns = { id: messageAttachments.id, filename: messageAttachments.filename, size: messageAttachments.size };
	const owned = await db.select(columns).from(messageAttachments)
		.where(and(eq(messageAttachments.messageId, messageId), eq(messageAttachments.delivery, "link"), isNull(messageAttachments.trashedAt)))
		.orderBy(messageAttachments.createdAt, messageAttachments.id);
	const referenced = await db.select(columns).from(messageLinkedFiles)
		.innerJoin(messageAttachments, eq(messageLinkedFiles.attachmentId, messageAttachments.id))
		.where(and(eq(messageLinkedFiles.messageId, messageId), isNull(messageAttachments.trashedAt)))
		.orderBy(messageLinkedFiles.createdAt, messageAttachments.id);
	return [...owned, ...referenced];
}

/**
 * Decides, right before the provider call, what goes attached and what as the message's one download link.
 * Resend and SES attach every in-memory file; Cloudflare links a file over 3 MB or one that would take the
 * message past 5 MiB (minus a margin) and marks its row "link". With anything linked, the link is created
 * (expiry counted from now) and a block naming the page, each file and the expiry goes into the body, above any quote.
 */
export async function prepareLinkedAttachments(
	env: CloudflareEnv,
	provider: "cloudflare" | "resend" | "ses",
	input: PrepareLinkedInput,
): Promise<{ attachments: AttachmentContent[]; html?: string; text?: string }> {
	let attachments = input.attachments;
	let estimatedBytes = 0;
	let toMark: { id: string; filename: string; size: number }[] = [];
	if (provider === "cloudflare") {
		const plan = planCloudflareAttachments(input.attachments, input);
		attachments = plan.direct;
		estimatedBytes = plan.estimatedBytes;
		toMark = plan.link.map((attachment) => {
			if (!attachment.storageId) throw new Error("Large attachment was not stored in object storage");
			return { id: attachment.storageId, filename: attachment.filename, size: attachment.content.byteLength };
		});
	}
	const linked = [...await listLinkedFiles(env, input.messageId), ...toMark];
	if (!linked.length) {
		if (provider === "cloudflare" && estimatedBytes > CLOUDFLARE_MESSAGE_LIMIT_BYTES) throw new Error("Message exceeds Cloudflare's 5 MiB email size limit");
		return { attachments, html: input.html, text: input.text };
	}
	const origin = getFilesOrigin(env);
	if (!origin) throw new LinksUnavailableError();
	const expiryDays = normalizeExpiryDays(input.expiryDays);
	const locale = toLinkLocale(input.locale);
	// Every check that can fail runs before anything is written: no row marked, no link created.
	if (provider === "cloudflare") {
		const draft = buildLinkBlock({ url: sharedLinkUrl(origin, "x".repeat(LINK_TOKEN_LENGTH)), files: linked, expiresAt: new Date(Date.now() + expiryDays * 24 * 60 * 60_000), locale });
		if (estimatedBytes + new TextEncoder().encode(draft.html + draft.text).byteLength + 4096 > CLOUDFLARE_MESSAGE_LIMIT_BYTES) {
			throw new Error("Message exceeds Cloudflare's 5 MiB email size limit even with download links");
		}
	}
	if (toMark.length) {
		await getDb(env).update(messageAttachments).set({ delivery: "link" })
			.where(and(inArray(messageAttachments.id, toMark.map((file) => file.id)), eq(messageAttachments.messageId, input.messageId)));
	}
	const link = await ensureSharedLink(env, { messageId: input.messageId, userId: input.userId, attachmentIds: linked.map((file) => file.id), expiryDays });
	const block = buildLinkBlock({ url: sharedLinkUrl(origin, link.token), files: linked, expiresAt: link.expiresAt, locale });
	return { attachments, ...insertLinkBlock(input, block) };
}

/**
 * Gives a send's linked files back to its draft after the send failed before any provider call: the rows the
 * publish batch moved (as "attached" again, so the next send decides afresh), and no link for the failed message.
 * The references that batch wrote go too: the draft's to the rows it owns again, and the failed message's copies
 * of the references the draft kept. Nothing happens once the draft is gone. Returns whether anything was given back.
 */
export async function returnLinkedFilesToDraft(env: CloudflareEnv, input: { messageId: string; sourceDraftId?: string; linkedAttachmentIds?: string[]; linkedReferenceIds?: string[] }): Promise<boolean> {
	const attachmentIds = input.linkedAttachmentIds ?? [];
	const referenceIds = input.linkedReferenceIds ?? [];
	if (!input.sourceDraftId || (!attachmentIds.length && !referenceIds.length)) return false;
	const db = getDb(env);
	const [draft] = await db.select({ id: messages.id }).from(messages).where(and(eq(messages.id, input.sourceDraftId), eq(messages.status, "draft"))).limit(1);
	if (!draft) return false;
	const returned = db.select({ id: messageAttachments.id }).from(messageAttachments)
		.where(and(inArray(messageAttachments.id, attachmentIds.length ? attachmentIds : [""]), eq(messageAttachments.messageId, draft.id)));
	await db.batch([
		db.update(messageAttachments).set({ messageId: draft.id, delivery: "attached" })
			.where(and(inArray(messageAttachments.id, attachmentIds.length ? attachmentIds : [""]), eq(messageAttachments.messageId, input.messageId))),
		db.delete(messageLinkedFiles).where(and(eq(messageLinkedFiles.messageId, draft.id), inArray(messageLinkedFiles.attachmentId, returned))),
		db.delete(messageLinkedFiles)
			.where(and(eq(messageLinkedFiles.messageId, input.messageId), inArray(messageLinkedFiles.attachmentId, referenceIds.length ? referenceIds : [""]))),
		db.delete(sharedLinks).where(eq(sharedLinks.messageId, input.messageId)),
	]);
	return true;
}

/**
 * The statements, for the batch that records `messageId` as sent, that hand it the files it references whose
 * owner is one of the sender's messages not confirmed out: a send whose outcome is unknown, a failed or waiting
 * one, a draft (a forward of the sender's own draft). The old owner keeps a reference, so its link still serves
 * the file, and trashing or deleting that leftover no longer ends the sent message's link or removes the object.
 * A file of a received or sent message stays with it.
 */
export function takeOverUnconfirmedLinkedFiles(db: AppDatabase, messageId: string, userId: string) {
	const referenced = db.select({ id: messageLinkedFiles.attachmentId }).from(messageLinkedFiles).where(eq(messageLinkedFiles.messageId, messageId));
	const unconfirmed = db.select({ id: messages.id }).from(messages).where(and(eq(messages.userId, userId), eq(messages.direction, "outbound"),
		inArray(messages.status, ["queued", "failed", "draft"]), ne(messages.id, messageId)));
	const takeable = and(inArray(messageAttachments.id, referenced), inArray(messageAttachments.messageId, unconfirmed), isNull(messageAttachments.trashedAt));
	const owned = db.select({ id: messageAttachments.id }).from(messageAttachments).where(eq(messageAttachments.messageId, messageId));
	return [
		// Before the move, while the old owner is still on the row.
		db.insert(messageLinkedFiles).select(db.select({ messageId: messageAttachments.messageId, attachmentId: messageAttachments.id,
			createdAt: sql<Date>`${Math.floor(Date.now() / 1000)}`.as("created_at") }).from(messageAttachments).where(takeable)).onConflictDoNothing(),
		db.update(messageAttachments).set({ messageId, delivery: "link" }).where(takeable),
		// The message owns them now; a message never also references its own file.
		db.delete(messageLinkedFiles).where(and(eq(messageLinkedFiles.messageId, messageId), inArray(messageLinkedFiles.attachmentId, owned))),
	] as const;
}
