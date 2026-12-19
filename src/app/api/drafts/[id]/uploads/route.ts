import { NextResponse } from "next/server";
import { and, eq, lt } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { agentDraftMetadata, attachmentUploadParts, attachmentUploads, messageAttachments, messages } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth/cookies";
import { newId } from "@/lib/ids";
import { cleanupUnpublishedAttachments, sanitizeFilename } from "@/lib/email/attachments";
import { abortUploads, getDraftLinkedBytes, toDraftAttachment } from "@/lib/email/attachment-uploads";
import { getFilesOrigin, LINK_FILE_MAX_BYTES, LINK_MESSAGE_MAX_BYTES, LINK_UPLOAD_ABANDON_MS } from "@/lib/email/large-file-policy";
import { commitAgentDraftMutation, DRAFT_CHANGED_ERROR } from "@/lib/agent/draft-mutation";
import { DRIVE_PART_BYTES } from "@/lib/drive/utils";
import { userOwnsDraft } from "../../utils";
import type { DraftUploadStartParams } from "./types";

/**
 * Starts the upload of a large file into a draft. The file itself is then sent as raw (non multipart/form-data)
 * PUT requests, as Drive does, because the runtime treats every multipart POST as a server action and rejects
 * bodies over 1 MB.
 */
export async function POST(request: Request, { params }: DraftUploadStartParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const db = getDb(env);
	const [draft] = await db.select().from(messages).where(eq(messages.id, id)).limit(1);
	if (!userOwnsDraft(draft, user.id)) return NextResponse.json({ error: "Draft not found" }, { status: 404 });
	if (!getFilesOrigin(env)) return NextResponse.json({ error: "Download links are not set up", code: "LINKS_UNAVAILABLE" }, { status: 409 });

	const body = await request.json().catch(() => ({})) as { name?: unknown; size?: unknown; contentType?: unknown; fingerprint?: unknown };
	const size = typeof body.size === "number" && Number.isInteger(body.size) && body.size >= 0 ? body.size : null;
	if (size === null) return NextResponse.json({ error: "Invalid file size" }, { status: 400 });
	if (size > LINK_FILE_MAX_BYTES) return NextResponse.json({ error: "File is too large" }, { status: 413 });
	const filename = sanitizeFilename(typeof body.name === "string" ? body.name : "");
	const contentType = typeof body.contentType === "string" && body.contentType ? body.contentType.slice(0, 255) : "application/octet-stream";
	const fingerprint = typeof body.fingerprint === "string" ? body.fingerprint.slice(0, 100) : "";

	// Uploads of this draft nobody came back to are discarded so they do not pile up.
	const stale = await db.select().from(attachmentUploads).where(and(eq(attachmentUploads.messageId, id), lt(attachmentUploads.updatedAt, new Date(Date.now() - LINK_UPLOAD_ABANDON_MS))));
	await abortUploads(env, stale);

	// The same file picked again continues the upload that was interrupted.
	if (fingerprint && size > 0) {
		const [pending] = await db.select().from(attachmentUploads).where(and(eq(attachmentUploads.messageId, id), eq(attachmentUploads.filename, filename), eq(attachmentUploads.size, size), eq(attachmentUploads.fingerprint, fingerprint))).limit(1);
		if (pending) {
			const done = await db.select({ partNumber: attachmentUploadParts.partNumber }).from(attachmentUploadParts).where(eq(attachmentUploadParts.uploadId, pending.id));
			await db.update(attachmentUploads).set({ updatedAt: new Date() }).where(eq(attachmentUploads.id, pending.id));
			return NextResponse.json({ id: pending.id, partSize: pending.partSize, parts: Math.ceil(size / pending.partSize), uploaded: done.map((part) => part.partNumber).sort((a, b) => a - b), resumed: true });
		}
	}

	if ((await getDraftLinkedBytes(env, id)) + size > LINK_MESSAGE_MAX_BYTES) return NextResponse.json({ error: "Linked files of this message exceed the limit" }, { status: 413 });

	// The upload's id becomes the attachment's id, so the object needs no move when it is finished.
	const attachmentId = newId("att");
	const r2Key = `attachments/${id}/${attachmentId}/${filename}`;

	// Multipart uploads need at least one part, so an empty file is simply stored.
	if (size === 0) {
		await env.BUCKET.put(r2Key, new Uint8Array(0), { httpMetadata: { contentType }, customMetadata: { filename, messageId: id } });
		const stored = { id: attachmentId, messageId: id, filename, type: contentType, size: 0, disposition: "attachment" as const, contentId: null, r2Key };
		const [agent] = await db.select({ revision: agentDraftMetadata.revision }).from(agentDraftMetadata).where(eq(agentDraftMetadata.draftId, id)).limit(1);
		try {
			if (agent) await commitAgentDraftMutation(env, { draftId: id, revision: agent.revision, added: [stored], human: true });
			else await db.insert(messageAttachments).values({ id: attachmentId, messageId: id, filename, contentType, size: 0, disposition: "attachment", delivery: "attached", r2Key });
		} catch (error) {
			await cleanupUnpublishedAttachments(env, [stored]);
			if (error instanceof Error && error.message === DRAFT_CHANGED_ERROR) return NextResponse.json({ error: error.message, code: "draft_changed" }, { status: 409 });
			throw error;
		}
		return NextResponse.json({ attachment: toDraftAttachment({ id: attachmentId, messageId: id, filename, contentType, size: 0 }) });
	}

	const upload = await env.BUCKET.createMultipartUpload(r2Key, { httpMetadata: { contentType }, customMetadata: { filename, messageId: id } });
	try {
		await db.insert(attachmentUploads).values({ id: attachmentId, messageId: id, filename, contentType, size, r2Key, uploadId: upload.uploadId, partSize: DRIVE_PART_BYTES, fingerprint });
	} catch (error) {
		await upload.abort().catch(() => undefined);
		throw error;
	}
	return NextResponse.json({ id: attachmentId, partSize: DRIVE_PART_BYTES, parts: Math.ceil(size / DRIVE_PART_BYTES), uploaded: [] });
}
