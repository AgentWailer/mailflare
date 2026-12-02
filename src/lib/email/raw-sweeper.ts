import { inArray, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { messages } from "@/db/schema";

const PREFIX = "inbound/";
/** Where the walk stopped last time; an object of its own so no migration is needed. */
export const RAW_SWEEP_CURSOR_KEY = "maintenance/raw-sweep-cursor";
/**
 * Longer than any queue can still hold the message that names an object: Cloudflare Queues keep a
 * message for at most 14 days, the dead-letter queue included, so a manual replay stays possible.
 */
export const RAW_SWEEP_SAFE_AGE_MS = 15 * 24 * 60 * 60 * 1000;
const PAGE = 1000;
const MAX_PAGES = 10;
/** D1 allows 100 bound parameters per statement. */
const LOOKUP_BATCH = 90;
/**
 * Lost mail is rare: a run that finds more orphans than this is not normal (a database being restored,
 * the wrong database bound), so it deletes nothing and says so.
 */
const MAX_ORPHAN_SHARE = 0.1;
const ORPHAN_ALARM_FLOOR = 50;

export type RawSweepResult = { examined: number; removed: number; refused?: true; skipped?: true };

/**
 * Once a day at 14:00 UTC, on the five-minute cron: away from the 02:00 backup, because a rescue backup
 * lists every live object and fails when one disappears before it is copied.
 */
export function isRawSweepSlot(time: Date): boolean {
	return time.getUTCHours() === 14 && time.getUTCMinutes() < 5;
}

async function backupInProgress(env: Pick<CloudflareEnv, "DB">): Promise<boolean> {
	return !!await env.DB.prepare("SELECT 1 AS busy FROM backups WHERE status IN ('queued','running') LIMIT 1").first();
}

/** `inbound/<Date.now()>-<id>.eml`: the key order is the arrival order. */
function keyTime(key: string): number | null {
	const match = /^inbound\/(\d{13})-/.exec(key);
	return match ? Number(match[1]) : null;
}

async function readCursor(bucket: R2Bucket): Promise<string | undefined> {
	const object = await bucket.get(RAW_SWEEP_CURSOR_KEY);
	const value = object ? (await object.text()).trim() : "";
	return value.startsWith(PREFIX) ? value : undefined;
}

/**
 * Daily: deletes raw MIME under `inbound/` that no stored message refers to and that is older than any
 * queue could still deliver. This catches what the cleanup in `processInboundMessage` cannot: mail dropped
 * after its final failed retry, and mail accepted for an address that never resolved to a mailbox.
 *
 * The keys sort by arrival time, so each run continues after the last key it examined and stops at the
 * first one that is still too young: after the backlog, a run lists one page and looks up one day of mail.
 */
export async function sweepOrphanedRawMail(env: Pick<CloudflareEnv, "DB" | "BUCKET">, now = new Date()): Promise<RawSweepResult> {
	if (await backupInProgress(env)) return { examined: 0, removed: 0, skipped: true };
	const db = getDb(env as CloudflareEnv);
	const cutoff = now.getTime() - RAW_SWEEP_SAFE_AGE_MS;
	const start = await readCursor(env.BUCKET);
	let after = start;
	const candidates: string[] = [];
	let reachedYoung = false;
	for (let page = 0; page < MAX_PAGES && !reachedYoung; page += 1) {
		const listing = await env.BUCKET.list({ prefix: PREFIX, startAfter: after, limit: PAGE });
		for (const object of listing.objects) {
			const time = keyTime(object.key);
			if (time != null && time > cutoff) { reachedYoung = true; break; }
			after = object.key;
			// A key in another format, or an object rewritten since, is left alone.
			if (time != null && object.uploaded.getTime() <= cutoff) candidates.push(object.key);
		}
		if (!listing.truncated || !listing.objects.length) break;
	}

	const orphans: string[] = [];
	for (let index = 0; index < candidates.length; index += LOOKUP_BATCH) {
		const batch = candidates.slice(index, index + LOOKUP_BATCH);
		const referenced = await db.select({ key: sql<string>`${messages.rawR2Key}` })
			.from(sql`${messages} indexed by messages_raw_r2_key_idx`)
			.where(inArray(messages.rawR2Key, batch));
		const kept = new Set(referenced.map((row) => row.key));
		orphans.push(...batch.filter((key) => !kept.has(key)));
	}
	if (orphans.length > ORPHAN_ALARM_FLOOR && orphans.length > candidates.length * MAX_ORPHAN_SHARE) {
		console.warn("Raw mail sweep refused: too many unreferenced objects", { examined: candidates.length, unreferenced: orphans.length });
		return { examined: candidates.length, removed: 0, refused: true };
	}
	if (orphans.length && await backupInProgress(env)) return { examined: candidates.length, removed: 0, skipped: true };
	for (let index = 0; index < orphans.length; index += 1000) await env.BUCKET.delete(orphans.slice(index, index + 1000));
	if (after && after !== start) await env.BUCKET.put(RAW_SWEEP_CURSOR_KEY, after, { httpMetadata: { contentType: "text/plain" } });
	return { examined: candidates.length, removed: orphans.length };
}
