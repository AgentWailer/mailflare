import { and, sql } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { messages } from "@/db/schema";
import { inIdSet } from "@/lib/db/id-set";
import { beforeCursor, type MessageCursor } from "@/lib/pagination";

// A rolling upgrade may briefly serve requests against the pre-0090 schema.
// Never retry a timeout or a broken query with a more expensive archive scan.
export function missingSummary(error: unknown) {
	for (let cause = error; cause instanceof Error; cause = cause.cause) {
		if (/no such (?:table|index): (?:main\.)?mail_(?:count_groups|inbox_heads|inbox_sizes|expired_snoozes)\b/i.test(cause.message)) return true;
	}
	return false;
}

export function groupedCounts(db: AppDatabase, mailboxIds: string[], viewerId: string) {
	return db.select({
		mailboxId: sql<string>`mailbox_id`,
		folderId: sql<string | null>`json_extract(bucket,'$.folder')`,
		category: sql`json_extract(bucket,'$.category')`.mapWith(messages.category),
		direction: sql`json_extract(bucket,'$.direction')`.mapWith(messages.direction),
		status: sql<string>`json_extract(bucket,'$.status')`,
		read: sql`json_extract(bucket,'$.read')`.mapWith(messages.read),
		starred: sql`json_extract(bucket,'$.starred')`.mapWith(messages.starred),
		snoozedUntil: sql`json_extract(bucket,'$.snooze')`.mapWith(messages.snoozedUntil),
		labels: sql<string>`json_extract(bucket,'$.labels')`,
		total: sql<number>`total`,
	}).from(sql`mail_count_groups`).where(and(
		inIdSet(sql`mailbox_id`, mailboxIds),
		sql`(json_extract(bucket,'$.status') not in ('draft','template') or json_extract(bucket,'$.owner') = ${viewerId})`,
	));
}

const inboxParams = new Set(["mailboxId", "direction", "status", "category", "timeZone", "group", "limit", "offset", "cursor"]);

/** Only the exact primary inbox policy indexed by 0090. Unknown filters take the general path. */
export async function inboxPage(db: AppDatabase, params: URLSearchParams, limit: number, offset: number, cursor?: MessageCursor) {
	const mailboxId = params.get("mailboxId");
	if (!mailboxId || params.get("direction") !== "inbound" || params.get("status") !== "received"
		|| (params.get("category") ?? "primary") !== "primary" || [...params.keys()].some(key => !inboxParams.has(key))) return null;

	// Only elapsed snoozes can change membership without a write. Rank that small
	// indexed set and replace the saved head only when the returning mail wins.
	const now = Math.floor(Date.now() / 1000);
	const returning = sql`with elapsed as (
		select id, created_at, coalesce(thread_id,id) as thread_key,
			row_number() over (partition by coalesce(thread_id,id) order by created_at desc,id desc) as position
		from messages indexed by mail_expired_snoozes
		where mailbox_id = ${mailboxId} and snoozed_until <= ${now} and status = 'received'
			and direction = 'inbound' and folder_id is null and category in ('primary','invoices','orders','social')
	), revived as (
		select e.id,e.created_at,e.thread_key,h.id as previous from elapsed e
		left join mail_inbox_heads h on h.mailbox_id = ${mailboxId} and h.thread_key = e.thread_key
		where e.position = 1 and (h.id is null or (e.created_at,e.id) > (h.created_at,h.id))
	)`;
	// Keep the seek and ordering inside the compound query so SQLite merges two
	// sorted inputs and stops at LIMIT, even on deep pages.
	const id = sql<string>`id`;
	const seek = beforeCursor(cursor, sql`created_at`, id);
	const source = sql`(${returning}
		select id,created_at from mail_inbox_heads where mailbox_id = ${mailboxId}
			and thread_key not in (select thread_key from revived) ${seek ? sql`and ${seek}` : sql.empty()}
		union all select id,created_at from revived ${seek ? sql`where ${seek}` : sql.empty()}
		order by created_at desc,id desc limit ${limit} offset ${cursor ? 0 : offset})`;
	try {
		const [[summary], rows] = await db.batch([
			db.select({
				total: sql<number>`coalesce((select total from mail_inbox_sizes where mailbox_id = ${mailboxId}),0) + count(*)`,
			}).from(sql`(${returning} select 1 from revived where previous is null)`),
			db.select({ id }).from(source),
		]);
		return { total: summary.total, ids: rows.map(row => row.id) };
	} catch (error) {
		if (missingSummary(error)) return null;
		throw error;
	}
}
