import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { agentDraftMetadata, attachmentUploadParts, attachmentUploads, messages } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth/cookies";
import { abortUploads, checkDraftLinkLimits, toDraftAttachment } from "@/lib/email/attachment-uploads";
import { cleanupUnpublishedAttachments } from "@/lib/email/attachments";
import { commitAgentDraftMutation, DRAFT_CHANGED_ERROR } from "@/lib/agent/draft-mutation";
import { DRIVE_MAX_PARTS } from "@/lib/drive/utils";
import { userOwnsDraft } from "../../../utils";
import type { DraftUploadParams } from "../types";

async function loadPending(request: Request, params: DraftUploadParams["params"]) {
	const { id, uploadId } = await params;
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) } as const;
	const db = getDb(env);
	const [draft] = await db.select().from(messages).where(eq(messages.id, id)).limit(1);
	const [item] = userOwnsDraft(draft, user.id)
		? await db.select().from(attachmentUploads).where(and(eq(attachmentUploads.id, uploadId), eq(attachmentUploads.messageId, id))).limit(1)
		: [];
	if (!item) return { error: NextResponse.json({ error: "Upload not found" }, { status: 404 }) } as const;
	const upload = env.BUCKET.resumeMultipartUpload(item.r2Key, item.uploadId);
	return { env, db, item, upload } as const;
}

/** Uploads one part. The body is the raw bytes of the part. */
export async function PUT(request: Request, { params }: DraftUploadParams) {
	const ctx = await loadPending(request, params);
	if (ctx.error) return ctx.error;
	const partNumber = Number(new URL(request.url).searchParams.get("part"));
	const length = Number(request.headers.get("content-length"));
	const { partSize, size } = ctx.item;
	const total = Math.ceil(size / partSize);
	if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > Math.min(total, DRIVE_MAX_PARTS)) return NextResponse.json({ error: "Invalid part number" }, { status: 400 });
	// R2 needs every part but the last to be the same size, and the size the client declared must add up.
	const expected = partNumber < total ? partSize : size - (total - 1) * partSize;
	if (!request.body || length !== expected) return NextResponse.json({ error: "Invalid part size" }, { status: 400 });
	const part = await ctx.upload.uploadPart(partNumber, request.body);
	await ctx.db.insert(attachmentUploadParts).values({ uploadId: ctx.item.id, partNumber, etag: part.etag }).onConflictDoUpdate({ target: [attachmentUploadParts.uploadId, attachmentUploadParts.partNumber], set: { etag: part.etag } });
	await ctx.db.update(attachmentUploads).set({ updatedAt: new Date() }).where(eq(attachmentUploads.id, ctx.item.id));
	return NextResponse.json({ partNumber, etag: part.etag });
}

/** Finishes the upload from the recorded parts and adds the file to the draft. How it is delivered is decided at send. */
export async function POST(request: Request, { params }: DraftUploadParams) {
	const ctx = await loadPending(request, params);
	if (ctx.error) return ctx.error;
	const { env, db, item } = ctx;
	const parts = await db.select({ partNumber: attachmentUploadParts.partNumber, etag: attachmentUploadParts.etag }).from(attachmentUploadParts).where(eq(attachmentUploadParts.uploadId, item.id));
	const total = Math.ceil(item.size / item.partSize);
	if (!total || parts.length !== total) return NextResponse.json({ error: "Some parts are missing" }, { status: 409 });
	// Two uploads started side by side may each have fitted; the limits are checked again before the file joins the draft.
	const overLimit = await checkDraftLinkLimits(env, item.messageId, item.size, item.id);
	if (overLimit) {
		await abortUploads(env, [item]);
		return NextResponse.json({ error: overLimit }, { status: 413 });
	}
	let object;
	try { object = await ctx.upload.complete(parts.sort((a, b) => a.partNumber - b.partNumber)); }
	catch { return NextResponse.json({ error: "Could not complete the upload" }, { status: 400 }); }

	const row = { id: item.id, messageId: item.messageId, filename: item.filename, contentType: item.contentType, size: object.size, disposition: "attachment" as const, delivery: "attached" as const, r2Key: item.r2Key };
	const stored = [{ ...toDraftAttachment(row), r2Key: row.r2Key }];
	// A cancel (DELETE) may have discarded the upload while it was being completed. The file joins the draft
	// only while the upload row still exists, in the same step that removes the row; otherwise the object
	// just completed is removed and the upload is reported gone.
	const gone = async () => {
		await cleanupUnpublishedAttachments(env, stored);
		return NextResponse.json({ error: "Upload not found" }, { status: 404 });
	};
	const [agent] = await db.select({ revision: agentDraftMetadata.revision }).from(agentDraftMetadata).where(eq(agentDraftMetadata.draftId, item.messageId)).limit(1);
	try {
		if (agent) {
			// The agent commit has its own guard, so the upload is claimed first: whoever removes its row owns it.
			const claimed = await env.DB.prepare("DELETE FROM attachment_uploads WHERE id=?").bind(item.id).run();
			if (!claimed.meta.changes) return await gone();
			await commitAgentDraftMutation(env, { draftId: item.messageId, revision: agent.revision, added: stored, human: true });
		} else {
			const [inserted] = await env.DB.batch([
				env.DB.prepare(`INSERT INTO message_attachments(id,message_id,filename,content_type,size,disposition,delivery,r2_key,created_at)
					SELECT ?,?,?,?,?,'attachment','attached',?,? WHERE EXISTS (SELECT 1 FROM attachment_uploads WHERE id=?)`)
					.bind(row.id, row.messageId, row.filename, row.contentType, row.size, row.r2Key, Math.floor(Date.now() / 1000), item.id),
				env.DB.prepare("DELETE FROM attachment_uploads WHERE id=?").bind(item.id),
			]);
			if (!inserted.meta.changes) return await gone();
		}
	} catch (error) {
		// Unless a row holds the completed object after all, it is removed with the upload so nothing is left behind.
		await cleanupUnpublishedAttachments(env, stored);
		await db.delete(attachmentUploads).where(eq(attachmentUploads.id, item.id)).catch(() => undefined);
		if (error instanceof Error && error.message === DRAFT_CHANGED_ERROR) return NextResponse.json({ error: error.message, code: "draft_changed" }, { status: 409 });
		throw error;
	}
	return NextResponse.json({ attachment: toDraftAttachment(row) });
}

/**
 * Abandons an upload and discards what was sent. 404 when its complete went through meanwhile and there was
 * nothing left to discard: the file it became is on the draft and is removed as an attachment.
 */
export async function DELETE(request: Request, { params }: DraftUploadParams) {
	const ctx = await loadPending(request, params);
	if (ctx.error) return ctx.error;
	if (!(await abortUploads(ctx.env, [ctx.item]))) return NextResponse.json({ error: "Upload not found" }, { status: 404 });
	return NextResponse.json({ ok: true });
}
