import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { resolveCurrentUser } from "@/lib/auth/cookies";
import { sendEmailSchema } from "@/lib/validators";
import { sendEmail } from "@/lib/email/send";
import { getUndoSeconds, parseSendRequest } from "./utils";
import { RequestBodyTooLargeError } from "@/lib/http/errors";
import { getSendErrorStatus } from "./error-utils";
import { getDb } from "@/db";
import { agentDraftMetadata, attachmentUploads, messages } from "@/db/schema";
import { eq } from "drizzle-orm";
import { listLinkedReferenceIds, loadMessageAttachmentContents, MAX_ATTACHMENT_COUNT, MissingAttachmentError } from "@/lib/email/attachments";
import { getOutboundAttachmentMaxMb } from "@/lib/email/attachment-policy";
import { getFilesOrigin, LINK_UPLOAD_STALE_MS } from "@/lib/email/large-file-policy";
import { abortUploads } from "@/lib/email/attachment-uploads";
import { normalizeExpiryDays } from "@/lib/email/shared-links-utils";
import { LinksUnavailableError } from "@/lib/email/linked-attachments";
import { planCloudflareAttachments } from "@/lib/email/linked-attachments-utils";
import { toLinkLocale } from "@/lib/email/link-block-utils";
import { getOutboundProviderConfig } from "@/lib/email/outbound-provider";
import { getRequestLocale } from "@/lib/i18n/server";
import { userOwnsDraft } from "@/app/api/drafts/utils";
import { DeliveryOutcomeError } from "@/lib/email/send-errors";
import { deleteMessageWithObjects } from "@/lib/email/message-cleanup";

export async function POST(request: Request) {
	const env = getEnv();
	const { user, failure } = await resolveCurrentUser(env, request);
	if (!user) {
		return NextResponse.json(
			{ error: failure === "origin" ? "Invalid origin" : "Unauthorized" },
			{ status: failure === "origin" ? 403 : 401 },
		);
	}
	let input;
	try {
		input = await parseSendRequest(request);
	} catch (error) {
		const tooLarge = error instanceof RequestBodyTooLargeError;
		return NextResponse.json({ error: tooLarge ? "Request body is too large" : "Invalid send request" }, { status: tooLarge ? 413 : 400 });
	}
	const { attachments = [], draftId, undoSeconds, linkExpiryDays, ...fields } = input;
	const parsed = sendEmailSchema.omit({ attachments: true }).safeParse(fields);
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}

	// Files already stored on the draft (a forwarded message's attachments) ride
	// along with whatever the composer uploaded in this request.
	let sourceDraft: { id: string; rawR2Key: string | null } | null = null;
	let linkedAttachmentIds: string[] = [];
	let linkedReferenceIds: string[] = [];
	try {
		if (draftId) {
			const db = getDb(env);
			const [draft] = await db.select().from(messages).where(eq(messages.id, draftId)).limit(1);
			if (!userOwnsDraft(draft, user.id)) {
				return NextResponse.json({ error: "Draft not found" }, { status: 404 });
			}
			const [agent] = await db.select({ draftId: agentDraftMetadata.draftId }).from(agentDraftMetadata).where(eq(agentDraftMetadata.draftId, draftId)).limit(1);
			if (agent) return NextResponse.json({ error: "Review and confirm this AI draft before sending" }, { status: 409 });
			// An upload touched in the last minutes is still going; one left by a reload, closed tab or crash is
			// discarded, so the draft can be sent without the file nobody is uploading any more.
			const pending = await db.select({ id: attachmentUploads.id, r2Key: attachmentUploads.r2Key, uploadId: attachmentUploads.uploadId, updatedAt: attachmentUploads.updatedAt })
				.from(attachmentUploads).where(eq(attachmentUploads.messageId, draftId));
			const staleBefore = Date.now() - LINK_UPLOAD_STALE_MS;
			if (pending.some((upload) => upload.updatedAt.getTime() >= staleBefore)) return NextResponse.json({ code: "UPLOAD_PENDING", error: "A file is still uploading" }, { status: 409 });
			await abortUploads(env, pending);
			// What this request carries takes its share of the in-memory budget and of the attachment count
			// first; the draft's files that do not fit go as a link and are never read.
			const requestBytes = attachments.reduce((total, file) => total + file.content.byteLength, 0);
			const { contents, linked } = await loadMessageAttachmentContents(env, draftId, {
				budgetBytes: (await getOutboundAttachmentMaxMb(env)) * 1_000_000 - requestBytes,
				maxCount: MAX_ATTACHMENT_COUNT - attachments.length,
			});
			attachments.push(...contents);
			linkedAttachmentIds = linked;
			linkedReferenceIds = await listLinkedReferenceIds(env, draftId);
			sourceDraft = { id: draftId, rawR2Key: draft.rawR2Key };
		}
		if (!getFilesOrigin(env) && (linkedAttachmentIds.length || linkedReferenceIds.length || await cloudflareWouldLink(env, parsed.data, attachments))) {
			return linksUnavailable();
		}

		// An undo window is a short scheduled send: the durable job waits, and
		// cancel-schedule takes the message back to Drafts until delivery claims it.
		// The window starts once the message is ready to wait (sendEmail), not while its files are still
		// being stored, and the answer says how much of it is left on this clock, not the browser's.
		const undoWindow = parsed.data.scheduledAt ? null : getUndoSeconds(undoSeconds);
		const result = await sendEmail(env, {
			userId: user.id,
			...parsed.data,
			...(undoWindow ? { undoSeconds: undoWindow } : {}),
			attachments,
			publicOrigin: new URL(request.url).origin,
			...(sourceDraft ? { sourceDraftId: sourceDraft.id, linkedAttachmentIds, linkedReferenceIds } : {}),
			linkExpiryDays: normalizeExpiryDays(linkExpiryDays),
			linkLocale: toLinkLocale(await getRequestLocale().catch(() => "en")),
		});
		// The message is out (or waiting): its draft goes with it, here and not only when the browser
		// asks afterwards. A second request for the same draft then finds none ("Draft not found")
		// instead of sending the message again. A removal that fails is left to the browser's own.
		if (sourceDraft) {
			const db = getDb(env);
			await deleteMessageWithObjects(env, db, sourceDraft.id, sourceDraft.rawR2Key).catch(async (error: unknown) => {
				// Storage refused one of its files. What must not stay is the draft itself: a draft that
				// can still be read can still be sent. Its row goes; a stray file is the lesser harm.
				console.warn("Sent message's draft files could not be removed", error instanceof Error ? error.message : error);
				await db.delete(messages).where(eq(messages.id, sourceDraft!.id)).catch((failure: unknown) => {
					console.error("Sent message's draft could not be removed", failure instanceof Error ? failure.message : failure);
				});
			});
		}
		return NextResponse.json(result.undoUntil
			? { ...result, undoUntil: result.undoUntil.toISOString(), undoRemainingMs: Math.max(0, result.undoUntil.getTime() - Date.now()) }
			: result);
	} catch (err) {
		if (err instanceof LinksUnavailableError) return linksUnavailable();
		if (err instanceof MissingAttachmentError) return NextResponse.json({ error: err.message, code: "attachment_unavailable", filename: err.filename }, { status: 409 });
		if (err instanceof DeliveryOutcomeError) return NextResponse.json({ error: err.message, code: err.code, ...(err.detail ? { detail: err.detail } : {}) }, { status: getSendErrorStatus(err.message) });
		const message = err instanceof Error ? err.message : "Send failed";
		const status = getSendErrorStatus(message);
		if (status >= 500) console.error("POST /api/send failed", { status, error: message });
		return NextResponse.json({ error: message }, { status });
	}
}

function linksUnavailable() {
	return NextResponse.json({ code: "LINKS_UNAVAILABLE", error: "Large files cannot be sent as download links on this installation" }, { status: 409 });
}

/** Whether Cloudflare would have to link one of the in-memory files (over 3 MB, or past its 5 MiB message). */
async function cloudflareWouldLink(env: CloudflareEnv, message: { from: string; subject: string; html?: string; text?: string }, attachments: Parameters<typeof planCloudflareAttachments>[0]) {
	if (!attachments.length) return false;
	let provider: Awaited<ReturnType<typeof getOutboundProviderConfig>>["provider"];
	try { provider = (await getOutboundProviderConfig(env, message.from)).provider; }
	catch { return false; } // A domain that cannot send is refused by sendEmail with its own reason.
	return provider === "cloudflare" && planCloudflareAttachments(attachments, { ...message, headers: {} }).link.length > 0;
}
