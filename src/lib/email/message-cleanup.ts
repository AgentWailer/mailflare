import { eq } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { messageAttachments, messages } from "@/db/schema";
import { abortMessageUploads } from "@/lib/email/attachment-uploads";

/**
 * Remove a message with every external object it owns. Its attachment rows are claimed and the message deleted in one
 * transaction, and then exactly the claimed objects go: a send that hands the message a file meanwhile either lands
 * first, and that file is among the rows claimed here, or finds the message gone and hands nothing over.
 */
export async function deleteMessageWithObjects(
	env: CloudflareEnv,
	db: AppDatabase,
	id: string,
	rawR2Key: string | null,
): Promise<void> {
	// Pending uploads first: their rows go with the message by cascade, and their parts would stay in storage.
	await abortMessageUploads(env, id);
	if (rawR2Key) await env.BUCKET.delete(rawR2Key);
	const [rows] = await db.batch([
		db.delete(messageAttachments).where(eq(messageAttachments.messageId, id)).returning({ r2Key: messageAttachments.r2Key }),
		db.delete(messages).where(eq(messages.id, id)),
	]);
	await Promise.all(rows.map((row) => env.BUCKET.delete(row.r2Key)));
}
