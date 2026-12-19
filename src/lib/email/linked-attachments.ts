import { and, eq, exists, gt, inArray, isNull, like, ne, not, notExists, or, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { getDb, type AppDatabase } from "@/db";
import { messageAttachments, messageLinkedFiles, messages, outboundJobs, sharedLinks } from "@/db/schema";
import type { AttachmentContent } from "./attachment-types";
import { getFilesOrigin } from "./large-file-policy";
import { ensureSharedLink } from "./shared-links";
import { normalizeExpiryDays, sharedLinkUrl } from "./shared-links-utils";
import { buildLinkBlock, insertLinkBlock, toLinkLocale, type LinkLocale } from "./link-block-utils";
import { CLOUDFLARE_MESSAGE_LIMIT_BYTES, planCloudflareAttachments } from "./linked-attachments-utils";

/** Length of a link token: 32 bytes as base64url without padding. */
const LINK_TOKEN_LENGTH = 43;

/** How long a send may stay "sending" before it counts as unknown (recovery marks it so; drafts are released). */
export const UNCERTAIN_AFTER_MS = 15 * 60 * 1000;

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
 * The kind a draft's "pending" reference goes back to: the one written with it ("recovery" for a file the send took
 * from the draft or carried as a recovery, "forward" for a forward's), also once that send has been deleted.
 */
function settledKind() {
	return sql<"forward" | "recovery">`coalesce(${messageLinkedFiles.priorKind}, 'recovery')`;
}

/** Whether the send `via` is recorded as accepted: its message or job is sent, or its job holds the provider's receipt. */
function acceptedSend(db: AppDatabase, via: SQLiteColumn | string): SQL {
	return or(
		exists(db.select({ id: messages.id }).from(messages).where(and(eq(messages.id, via), eq(messages.status, "sent")))),
		exists(db.select({ id: outboundJobs.id }).from(outboundJobs)
			.where(and(eq(outboundJobs.messageId, via), or(eq(outboundJobs.status, "sent"), like(outboundJobs.error, '{"accepted":%'))))),
	)!;
}

/**
 * The statement that, once the send `messageId` may have gone out but is not confirmed, lets its draft go again: the
 * draft's references pending on that send take their kind back. Never once that send is recorded as accepted, also
 * when the answer to that record was lost: the draft then stays held, as sent.
 */
export function releaseDraftReferences(db: AppDatabase, draftId: string, messageId: string) {
	return db.update(messageLinkedFiles).set({ kind: settledKind(), viaMessageId: null, priorKind: null })
		.where(and(eq(messageLinkedFiles.messageId, draftId), eq(messageLinkedFiles.kind, "pending"), eq(messageLinkedFiles.viaMessageId, messageId),
			not(acceptedSend(db, messageId))));
}

/**
 * Before a draft is sent. Its references still "pending" on an earlier send of it, whose end could not be recorded,
 * take their kind back once that send is settled without going out: it failed, its outcome is unknown, it has been
 * "sending" since before `uncertainBefore` (as recovery counts it unknown), or it is gone. While that send waits or is
 * under way, once it went out or its acceptance is recorded, or once it was taken back to Drafts, the draft is
 * refused: it would go twice. The same guard keeps a draft's files while a send of it holds them.
 */
export async function settleDraftReferences(env: CloudflareEnv, draftId: string, uncertainBefore: Date): Promise<void> {
	const db = getDb(env);
	const waiting = await db.select({ via: messageLinkedFiles.viaMessageId, status: messages.status }).from(messageLinkedFiles)
		.leftJoin(messages, eq(messages.id, messageLinkedFiles.viaMessageId))
		.where(and(eq(messageLinkedFiles.messageId, draftId), eq(messageLinkedFiles.kind, "pending")));
	if (!waiting.length) return;
	const sends = [...new Set(waiting.flatMap((row) => row.via && row.status ? [row.via] : []))];
	const jobs = sends.length ? await db.select({ messageId: outboundJobs.messageId, status: outboundJobs.status, error: outboundJobs.error, updatedAt: outboundJobs.updatedAt })
		.from(outboundJobs).where(inArray(outboundJobs.messageId, sends)) : [];
	const holding = waiting.some((row) => row.via && row.status && (row.status === "sent" || row.status === "draft" || jobs.some((job) => job.messageId === row.via &&
		(job.status === "queued" || job.status === "sent" || job.error?.startsWith('{"accepted":') || (job.status === "sending" && job.updatedAt > uncertainBefore)))));
	if (holding) throw new Error("This draft was already sent");
	await db.update(messageLinkedFiles).set({ kind: settledKind(), viaMessageId: null, priorKind: null })
		.where(and(eq(messageLinkedFiles.messageId, draftId), eq(messageLinkedFiles.kind, "pending"),
			or(isNull(messageLinkedFiles.viaMessageId), inArray(messageLinkedFiles.viaMessageId, sends)), not(acceptedSend(db, messageLinkedFiles.viaMessageId))));
}

/**
 * Gives a send's linked files back to its draft after the send failed before any provider call: the rows the
 * publish batch moved (as "attached" again, so the next send decides afresh), and no link for the failed message.
 * The references that batch wrote go too: the draft's to the rows it owns again, and the failed message's copies;
 * the draft's other references pending on this send take their kind back. Nothing happens once the draft is gone.
 * Returns whether anything was given back.
 */
export async function returnLinkedFilesToDraft(env: CloudflareEnv, input: { messageId: string; sourceDraftId?: string; linkedAttachmentIds?: string[]; linkedReferenceIds?: string[] }): Promise<boolean> {
	const attachmentIds = input.linkedAttachmentIds ?? [];
	if (!input.sourceDraftId || (!attachmentIds.length && !input.linkedReferenceIds?.length)) return false;
	const db = getDb(env);
	const [draft] = await db.select({ id: messages.id }).from(messages).where(and(eq(messages.id, input.sourceDraftId), eq(messages.status, "draft"))).limit(1);
	if (!draft) return false;
	const returned = db.select({ id: messageAttachments.id }).from(messageAttachments).where(eq(messageAttachments.messageId, draft.id));
	await db.batch([
		db.update(messageAttachments).set({ messageId: draft.id, delivery: "attached" })
			.where(and(inArray(messageAttachments.id, attachmentIds), eq(messageAttachments.messageId, input.messageId))),
		db.delete(messageLinkedFiles).where(and(eq(messageLinkedFiles.messageId, draft.id), eq(messageLinkedFiles.viaMessageId, input.messageId),
			inArray(messageLinkedFiles.attachmentId, returned))),
		// Before the failed message's copies go: they say which kind each reference had.
		releaseDraftReferences(db, draft.id, input.messageId),
		db.delete(messageLinkedFiles).where(eq(messageLinkedFiles.messageId, input.messageId)),
		db.delete(sharedLinks).where(eq(sharedLinks.messageId, input.messageId)),
	]);
	return true;
}

/**
 * The statements, for the batch that records `messageId` as sent, that hand it the files it references as "recovery"
 * whose owner is one of the sender's leftovers of a send not confirmed out: a failed or queued outbound message with no
 * job waiting, under way (since `uncertainBefore`) or sent. Never a draft's, a sent or a received message's file, and
 * never a forward's. The leftover keeps a reference, so its link still serves the file, and trashing or deleting it no
 * longer ends the sent message's link or removes the object. Nothing moves once `messageId` is trashed or gone, so a
 * permanent delete of it never misses a file. Put them before the status update: they look at the status before it.
 */
export function takeOverRecoveredLinkedFiles(db: AppDatabase, messageId: string, userId: string, uncertainBefore: Date) {
	const recovering = db.select({ id: messageLinkedFiles.attachmentId }).from(messageLinkedFiles)
		.where(and(eq(messageLinkedFiles.messageId, messageId), eq(messageLinkedFiles.kind, "recovery")));
	const active = db.select({ id: outboundJobs.id }).from(outboundJobs).where(and(eq(outboundJobs.messageId, messages.id),
		or(inArray(outboundJobs.status, ["queued", "sent"]), and(eq(outboundJobs.status, "sending"), gt(outboundJobs.updatedAt, uncertainBefore)))));
	const leftovers = db.select({ id: messages.id }).from(messages).where(and(eq(messages.userId, userId), eq(messages.direction, "outbound"),
		inArray(messages.status, ["queued", "failed"]), ne(messages.id, messageId), notExists(active)));
	const destination = exists(db.select({ id: messages.id }).from(messages).where(and(eq(messages.id, messageId), ne(messages.status, "trash"))));
	const takeable = and(inArray(messageAttachments.id, recovering), inArray(messageAttachments.messageId, leftovers), isNull(messageAttachments.trashedAt), destination);
	const owned = db.select({ id: messageAttachments.id }).from(messageAttachments).where(eq(messageAttachments.messageId, messageId));
	return [
		// Before the move, while the old owner is still on the row.
		db.insert(messageLinkedFiles).select(db.select({ messageId: messageAttachments.messageId, attachmentId: messageAttachments.id,
			createdAt: sql<Date>`${Math.floor(Date.now() / 1000)}`.as("created_at"), kind: sql<"forward">`'forward'`.as("kind"),
			viaMessageId: sql<string | null>`null`.as("via_message_id"), priorKind: sql<null>`null`.as("prior_kind") }).from(messageAttachments).where(takeable)).onConflictDoNothing(),
		db.update(messageAttachments).set({ messageId, delivery: "link" }).where(takeable),
		// The message owns them now; a message never also references its own file.
		db.delete(messageLinkedFiles).where(and(eq(messageLinkedFiles.messageId, messageId), inArray(messageLinkedFiles.attachmentId, owned))),
	] as const;
}
