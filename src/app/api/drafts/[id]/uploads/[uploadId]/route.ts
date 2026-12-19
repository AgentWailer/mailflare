import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { agentDraftMetadata, attachmentUploadParts, attachmentUploads, messageAttachments, messages } from "@/db/schema";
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
	const [agent] = await db.select({ revision: agentDraftMetadata.revision }).from(agentDraftMetadata).where(eq(agentDraftMetadata.draftId, item.messageId)).limit(1);
	try {
		if (agent) {
			await commitAgentDraftMutation(env, { draftId: item.messageId, revision: agent.revision, added: [{ ...toDraftAttachment(row), r2Key: row.r2Key }], human: true });
			await db.delete(attachmentUploads).where(eq(attachmentUploads.id, item.id));
		} else {
			await db.batch([
				db.insert(messageAttachments).values(row),
				db.delete(attachmentUploads).where(eq(attachmentUploads.id, item.id)),
			]);
		}
	} catch (error) {
		// Unless a row holds the completed object after all, it is removed with the upload so nothing is left behind.
		await cleanupUnpublishedAttachments(env, [{ ...toDraftAttachment(row), r2Key: row.r2Key }]);
		await db.delete(attachmentUploads).where(eq(attachmentUploads.id, item.id)).catch(() => undefined);
		if (error instanceof Error && error.message === DRAFT_CHANGED_ERROR) return NextResponse.json({ error: error.message, code: "draft_changed" }, { status: 409 });
		throw error;
	}
	return NextResponse.json({ attachment: toDraftAttachment(row) });
}

/** Abandons an upload and discards what was sent. */
export async function DELETE(request: Request, { params }: DraftUploadParams) {
	const ctx = await loadPending(request, params);
	if (ctx.error) return ctx.error;
	await abortUploads(ctx.env, [ctx.item]);
	return NextResponse.json({ ok: true });
}
