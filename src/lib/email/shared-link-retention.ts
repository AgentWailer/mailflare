import { inArray, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { sharedLinks } from "@/db/schema";
import { abortAbandonedUploads } from "@/lib/email/attachment-uploads";
import { LINK_UPLOAD_ABANDON_MS } from "@/lib/email/large-file-policy";

export const SHARED_LINK_RETENTION_DAYS = 90;
/** Upper bound of links deleted per run, so one nightly run cannot hold D1 for long. */
const MAX_LINKS_PER_RUN = 500;
const BATCH_SIZE = 100;

/**
 * Nightly cleanup: deletes shared links that ended (expired or revoked) more than 90 days ago, then aborts uploads
 * nobody touched for a day. Deleting a link removes its file rows by cascade and never the attachments or stored objects,
 * which stay with the sent message. Up to 500 links go per run; a larger backlog is finished by the next runs.
 */
export async function runSharedLinkRetention(env: CloudflareEnv, now = new Date()): Promise<void> {
	const db = getDb(env);
	const cutoff = Math.floor(now.getTime() / 1000) - SHARED_LINK_RETENTION_DAYS * 86_400;
	for (let deleted = 0; deleted < MAX_LINKS_PER_RUN; ) {
		const limit = Math.min(BATCH_SIZE, MAX_LINKS_PER_RUN - deleted);
		const batch = await db.select({ id: sharedLinks.id }).from(sharedLinks)
			.where(sql`max(${sharedLinks.expiresAt}, coalesce(${sharedLinks.revokedAt}, ${sharedLinks.expiresAt})) < ${cutoff}`)
			.limit(limit);
		if (!batch.length) break;
		await db.delete(sharedLinks).where(inArray(sharedLinks.id, batch.map((row) => row.id)));
		deleted += batch.length;
		if (batch.length < limit) break;
	}
	await abortAbandonedUploads(env, new Date(now.getTime() - LINK_UPLOAD_ABANDON_MS));
}
