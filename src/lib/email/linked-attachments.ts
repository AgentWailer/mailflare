import { and, eq, inArray, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { messageAttachments, messageLinkedFiles } from "@/db/schema";
import type { AttachmentContent } from "./attachment-types";
import { getFilesOrigin } from "./large-file-policy";
import { ensureSharedLink } from "./shared-links";
import { normalizeExpiryDays, sharedLinkUrl } from "./shared-links-utils";
import { appendLinkBlock, buildLinkBlock, toLinkLocale, type LinkLocale } from "./link-block-utils";
import { CLOUDFLARE_MESSAGE_LIMIT_BYTES, planCloudflareAttachments } from "./linked-attachments-utils";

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
 * (expiry counted from now) and a block naming the page, each file and the expiry is appended to the body.
 */
export async function prepareLinkedAttachments(
	env: CloudflareEnv,
	provider: "cloudflare" | "resend" | "ses",
	input: PrepareLinkedInput,
): Promise<{ attachments: AttachmentContent[]; html?: string; text?: string }> {
	let attachments = input.attachments;
	let estimatedBytes = 0;
	if (provider === "cloudflare") {
		const plan = planCloudflareAttachments(input.attachments, input);
		attachments = plan.direct;
		estimatedBytes = plan.estimatedBytes;
		if (plan.link.length) {
			if (!getFilesOrigin(env)) throw new LinksUnavailableError();
			const ids = plan.link.map((attachment) => {
				if (!attachment.storageId) throw new Error("Large attachment was not stored in object storage");
				return attachment.storageId;
			});
			await getDb(env).update(messageAttachments).set({ delivery: "link" })
				.where(and(inArray(messageAttachments.id, ids), eq(messageAttachments.messageId, input.messageId)));
		}
	}
	const linked = await listLinkedFiles(env, input.messageId);
	if (!linked.length) {
		if (provider === "cloudflare" && estimatedBytes > CLOUDFLARE_MESSAGE_LIMIT_BYTES) throw new Error("Message exceeds Cloudflare's 5 MiB email size limit");
		return { attachments, html: input.html, text: input.text };
	}
	const origin = getFilesOrigin(env);
	if (!origin) throw new LinksUnavailableError();
	const link = await ensureSharedLink(env, { messageId: input.messageId, userId: input.userId, attachmentIds: linked.map((file) => file.id), expiryDays: normalizeExpiryDays(input.expiryDays) });
	const block = buildLinkBlock({ url: sharedLinkUrl(origin, link.token), files: linked, expiresAt: link.expiresAt, locale: toLinkLocale(input.locale) });
	const body = appendLinkBlock(input, block);
	if (provider === "cloudflare" && estimatedBytes + new TextEncoder().encode(block.html + block.text).byteLength + 4096 > CLOUDFLARE_MESSAGE_LIMIT_BYTES) {
		throw new Error("Message exceeds Cloudflare's 5 MiB email size limit even with download links");
	}
	return { attachments, ...body };
}
