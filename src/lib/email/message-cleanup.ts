import { eq } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { messages } from "@/db/schema";
import { deleteMessageAttachmentsWithObjects } from "@/lib/email/attachments";
import { abortMessageUploads } from "@/lib/email/attachment-uploads";

/** Remove every external object owned by a message before deleting its row. */
export async function deleteMessageWithObjects(
	env: CloudflareEnv,
	db: AppDatabase,
	id: string,
	rawR2Key: string | null,
): Promise<void> {
	// Pending uploads first: their rows go with the message by cascade, and their parts would stay in storage.
	await abortMessageUploads(env, id);
	await deleteMessageAttachmentsWithObjects(env, id);
	if (rawR2Key) await env.BUCKET.delete(rawR2Key);
	await db.delete(messages).where(eq(messages.id, id));
}
