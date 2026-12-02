import { getJmapRevision } from "./revision";
import type { JmapContext } from "./types";

/**
 * Answers that depend only on stored messages, labels, folders and mailboxes, kept in memory between
 * requests of one isolate and keyed by what moves whenever any of those is written:
 *  - the JMAP revision (`jmap_mailbox_revisions`, bumped by triggers on every message, folder, mailbox
 *    and alias write), and
 *  - the newest sequence of the app's change log (`mail_changes`, written by triggers on messages and on
 *    message labels, which the revision does not see).
 * While both stand still, the mailbox counts cannot have changed, so a client polling an idle account is
 * answered without scanning `messages` again; on D1 that scan is billed per row read.
 *
 * Rules that keep it correct: the key is read before the value is loaded, so a write landing in between
 * files the newer value under the older key, which no later request asks for; entries belong to one
 * database binding; entries expire after an hour as a backstop; a database without the change log is
 * never cached. Values must not depend on the clock: callers cache raw rows and fold them per request.
 */
const TTL_MS = 60 * 60_000;
const MAX_ENTRIES = 64;

type Entry = { expires: number; value: Promise<unknown> };
const caches = new WeakMap<object, Map<string, Entry>>();

async function changeLogSequence(ctx: JmapContext): Promise<number | null> {
	try {
		const row = await ctx.env.DB.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'mail_changes'").first<{ seq: number }>();
		// No row yet means an empty log, which still moves with the first write.
		return row?.seq ?? 0;
	} catch {
		// Before migration 0085 label writes leave no trace the key could follow.
		return null;
	}
}

/** `load()`'s answer while nothing it reads has been written. The value is shared between requests: treat it as read-only. */
export async function cachedForState<T>(ctx: JmapContext, key: string, load: () => Promise<T>): Promise<T> {
	const database = ctx.env?.DB as unknown;
	if (!database || typeof database !== "object") return load();
	const [revision, sequence] = await Promise.all([getJmapRevision(ctx), changeLogSequence(ctx)]);
	if (sequence === null) return load();

	let cache = caches.get(database);
	if (!cache) caches.set(database, (cache = new Map()));
	const fullKey = `${ctx.auth.userId}\n${revision}\n${sequence}\n${key}`;
	const now = Date.now();
	const hit = cache.get(fullKey);
	if (hit && hit.expires > now) return hit.value as Promise<T>;

	const value = load();
	const entry: Entry = { expires: now + TTL_MS, value };
	cache.delete(fullKey);
	cache.set(fullKey, entry);
	// A failed load is retried by the next caller instead of failing it too.
	value.catch(() => { if (cache.get(fullKey) === entry) cache.delete(fullKey); });
	// Oldest first: a Map iterates in insertion order.
	for (const oldest of cache.keys()) {
		if (cache.size <= MAX_ENTRIES) break;
		cache.delete(oldest);
	}
	return value;
}
