import { inIdSet } from "@/lib/db/id-set";
import { missingSummary } from "@/lib/messages/mail-summaries";
import { and, count, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { messages } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { listAccessibleMailboxIds } from "@/lib/mailboxes/access";
import { INBOX_CATEGORIES } from "@/lib/mail-sorting/categories";

/** Relevant unread inbox mail, excluding spam, trash and snoozed mail. */
export async function getUnreadBadgeCount(db: AppDatabase, user: SessionUser): Promise<number> {
	const mailboxIds = await listAccessibleMailboxIds(db, user);
	if (mailboxIds.length === 0) return 0;
	try {
		const [summary] = await db.select({ unread: sql<number>`coalesce(sum(total),0)` })
			.from(sql`mail_count_groups`).where(and(
				inIdSet(sql`mailbox_id`, mailboxIds),
				sql`json_extract(bucket,'$.direction') = 'inbound' and json_extract(bucket,'$.status') = 'received'
					and json_extract(bucket,'$.read') = 0 and json_extract(bucket,'$.folder') is null
					and coalesce(json_extract(bucket,'$.snooze'),0) <= ${Math.floor(Date.now()/1000)}`,
				inArray(sql`json_extract(bucket,'$.category')`, INBOX_CATEGORIES),
			));
		return summary.unread;
	} catch (error) {
		if (!missingSummary(error)) throw error;
	}
	const [row] = await db.select({ unread: count() }).from(messages).where(and(
		inIdSet(messages.mailboxId, mailboxIds),
		eq(messages.direction, "inbound"),
		eq(messages.status, "received"),
		eq(messages.read, false),
		inArray(messages.category, INBOX_CATEGORIES),
		isNull(messages.folderId),
		or(isNull(messages.snoozedUntil), lte(messages.snoozedUntil, new Date())),
	));
	return row?.unread ?? 0;
}
