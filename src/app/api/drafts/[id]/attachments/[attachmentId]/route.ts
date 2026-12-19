import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { agentDraftMetadata, messageAttachments, messageLinkedFiles, messages } from "@/db/schema";
import { requireUser } from "@/lib/auth/cookies";
import { deleteMessageAttachment, isHeldReference, removeLinkedReference } from "@/lib/email/attachments";
import { commitAgentDraftMutation, DRAFT_CHANGED_ERROR } from "@/lib/agent/draft-mutation";
import { settleDraftReferences, UNCERTAIN_AFTER_MS } from "@/lib/email/linked-attachments";
import { userOwnsDraft } from "../../../utils";

type DraftAttachmentRouteParams = {
	params: Promise<{ id: string; attachmentId: string }>;
};

/**
 * Drop one file from a draft, e.g. an attachment carried over by Forward the user does not want to send.
 * For a file the draft only references (a forward's linked file) just the reference goes; the original stays.
 * While a send of the draft holds its files (the same guard as sending it), nothing is removed: 409.
 */
export async function DELETE(request: Request, { params }: DraftAttachmentRouteParams) {
	const { id, attachmentId } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	const db = getDb(env);
	const [draft] = await db.select().from(messages).where(eq(messages.id, id)).limit(1);

	if (!userOwnsDraft(draft, user.id)) {
		return NextResponse.json({ error: "Draft not found" }, { status: 404 });
	}
	// Removing a file a send of this draft holds would let the draft go a second time.
	try {
		await settleDraftReferences(env, id, new Date(Date.now() - UNCERTAIN_AFTER_MS));
	} catch (error) {
		if (error instanceof Error && error.message === "This draft was already sent") return NextResponse.json({ error: error.message }, { status: 409 });
		throw error;
	}

	const [agent] = await db.select({ revision: agentDraftMetadata.revision }).from(agentDraftMetadata).where(eq(agentDraftMetadata.draftId, id)).limit(1);
	if (agent) {
		const [file] = await db.select().from(messageAttachments).where(and(eq(messageAttachments.messageId, id), eq(messageAttachments.id, attachmentId))).limit(1);
		const [reference] = file ? [] : await db.select().from(messageLinkedFiles).where(and(eq(messageLinkedFiles.messageId, id), eq(messageLinkedFiles.attachmentId, attachmentId))).limit(1);
		if (!file && !reference) return NextResponse.json({ error: "Attachment not found" }, { status: 404 });
		try {
			await commitAgentDraftMutation(env, { draftId: id, revision: agent.revision, human: true,
				...(file ? { removeIds: [attachmentId] } : { removeReferenceIds: [attachmentId] }) });
		} catch (error) {
			if (error instanceof Error && error.message === DRAFT_CHANGED_ERROR) return NextResponse.json({ error: error.message, code: "draft_changed" }, { status: 409 });
			throw error;
		}
		if (file) await Promise.allSettled([env.BUCKET.delete(file.r2Key)]);
		// A send that published its hold after the check above keeps the reference (the delete skips "pending").
		if (!file && await isHeldReference(env, id, attachmentId)) return NextResponse.json({ error: "This draft was already sent" }, { status: 409 });
	} else if (!await deleteMessageAttachment(env, id, attachmentId) && !await removeLinkedReference(env, id, attachmentId)) {
		if (await isHeldReference(env, id, attachmentId)) return NextResponse.json({ error: "This draft was already sent" }, { status: 409 });
		return NextResponse.json({ error: "Attachment not found" }, { status: 404 });
	}
	return NextResponse.json({ ok: true });
}
