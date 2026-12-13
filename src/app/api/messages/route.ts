import { inboxPage } from "@/lib/messages/mail-summaries";
import { inIdSet } from "@/lib/db/id-set";
import { beforeCursor, decodeMessageCursor, encodeMessageCursor, parsePagination } from "@/lib/pagination";
import { publicDeliveryError } from "@/lib/email/scheduled";
import { requestTiming } from "@/lib/server-timing";
import { getListAttachmentCounts } from "@/lib/messages/list-attachments";
import { getMessageLabels, getConversationLabels } from "@/lib/mail-sorting/labels";
import { after, NextResponse } from "next/server";
import { eq, desc, and, count, isNotNull, inArray, notInArray, sql, sum } from "drizzle-orm";
import { messageListFilterConditions } from "@/lib/messages/list-filter";
import type { SQL } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getDb } from "@/db";
import { messages, outboundJobs } from "@/db/schema";
import { getContactMaps } from "@/lib/contacts/service";
import { getFirstEmailAddressEntry, normalizeEmailAddress } from "@/lib/email/address";
import { hasMailboxPermission, listAccessibleMailboxes } from "@/lib/mailboxes/access";
import { tracksAccountIdentity } from "@/lib/profile/identity-utils";
import { getRequestTimeZone } from "@/lib/time/utils";
import { getMessageListColumns, loadConversationPage, loadConversationRows } from "./utils";
import { repairVisiblePreviews } from "@/lib/messages/preview-repair";
import { cleanSnippetText, needsSnippetRepair } from "@/lib/email/snippet";
import type { ListMessage } from "./types";

export async function GET(request: Request) {
	const timing = requestTiming();
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) {
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	}
	timing.mark("auth");

	const url = new URL(request.url);
	const mailboxId = url.searchParams.get("mailboxId");
	const status = url.searchParams.get("status");
	const scheduled = url.searchParams.get("scheduled");
	const pagination = parsePagination(url.searchParams);
	if (!pagination) return NextResponse.json({ error: "Invalid limit or offset" }, { status: 400 });
	const { limit, offset } = pagination;
	const rawCursor = url.searchParams.get("cursor");
	const cursor = rawCursor === null ? undefined : decodeMessageCursor(rawCursor);
	if (cursor === null) return NextResponse.json({ error: "Invalid cursor" }, { status: 400 });
	// Conversation view: one row per thread, represented by its newest message
	// that matches the filter. Drafts are never grouped.
	const groupByThread = url.searchParams.get("group") === "thread" && status !== "draft";

	const db = getDb(env);
	const accessibleMailboxes = (await listAccessibleMailboxes(db, user)).filter(mailbox => hasMailboxPermission(mailbox.permission, "read_only"));
	const accessibleMailboxIds = accessibleMailboxes.map((mailbox) => mailbox.id);
	const conditions: SQL[] = [];
	if (mailboxId) {
		// The list already enforces ownership, current grants and disabled mailboxes.
		if (!accessibleMailboxIds.includes(mailboxId)) {
			return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
		}
		conditions.push(eq(messages.mailboxId, mailboxId));
	} else if (accessibleMailboxIds.length > 0) {
		conditions.push(inIdSet(messages.mailboxId, accessibleMailboxIds));
	} else {
		conditions.push(eq(messages.userId, user.id));
	}
	try {
		conditions.push(...messageListFilterConditions(db, url.searchParams, getRequestTimeZone(request, user.timeZone), user.id));
	} catch (error) {
		if (error instanceof Error && error.message === "Invalid category") return NextResponse.json({ error: "Invalid category" }, { status: 400 });
		throw error;
	}
	timing.mark("access");
	const where = and(...conditions);
	// Messages that were never threaded (older rows, drafts) stand alone.
	const threadKey = sql<string>`coalesce(${messages.threadId}, ${messages.id})`;

	// The list renders `snippet`. Bodies stay on the thread endpoint.
	const messageListColumns = getMessageListColumns();

	let total = 0;
	let hasMore: boolean;
	let rows: ListMessage[];
	// Which stored messages each visible row stands for, so acting on a
	// conversation row acts on the whole conversation within this folder.
	const threadMessageIds = new Map<string, string[]>();
	if (groupByThread) {
		const metadataOnlyScan = accessibleMailboxIds.length > 0 && url.searchParams.get("starred") === "true"
			&& !url.searchParams.get("q") && !url.searchParams.get("title");
		const page = await inboxPage(db, url.searchParams, limit + 1, offset, cursor)
			?? await loadConversationPage({ db, where, offset, limit: limit + 1, metadataOnlyScan, cursor });
		total = page.total;
		hasMore = page.ids.length > limit;
		const ids = page.ids.slice(0, limit);
		rows = await loadConversationRows({ db, where, ids });
		const rowById = new Map(rows.map((row) => [row.id, row]));
		rows = ids.map((id) => rowById.get(id)).filter((row): row is ListMessage => !!row);
	} else {
		const [totals, pageRows] = await db.batch([
			db.select({ total: count() }).from(messages).where(where),
			db.select(messageListColumns)
				.from(messages)
				.where(and(where, beforeCursor(cursor, messages.createdAt, messages.id)))
				.orderBy(desc(messages.createdAt), desc(messages.id))
				.limit(limit + 1)
				.offset(cursor ? 0 : offset),
		]);
		total = totals[0]?.total ?? 0;
		hasMore = pageRows.length > limit;
		rows = pageRows.slice(0, limit);
	}
	timing.mark("list");
	// All enrichment depends only on this page: launch it together instead of
	// making the browser wait for each independent D1 metadata round trip.
	const keys = rows.map(row => row.threadId ?? row.id);
	const membersPromise = groupByThread && keys.length
		? db.select({ id: messages.id, key: threadKey }).from(messages).where(and(where, inIdSet(threadKey, keys)))
		: Promise.resolve([]);
	const threadIds = Array.from(new Set(rows.map(row => row.threadId).filter((id): id is string => !!id)));
	const scope = mailboxId ? eq(messages.mailboxId, mailboxId)
		: accessibleMailboxIds.length ? inIdSet(messages.mailboxId, accessibleMailboxIds) : eq(messages.userId, user.id);
	const threadCountsPromise = threadIds.length
		? db.select({ threadId: messages.threadId, total: count(), unread: sum(sql`case when ${messages.read} = 0 then 1 else 0 end`) })
			.from(messages).where(and(scope, inIdSet(messages.threadId, threadIds), isNotNull(messages.threadId), notInArray(messages.status, ["draft", "trash"]))).groupBy(messages.threadId)
		: Promise.resolve([]);
	const jobsPromise = scheduled === "true" && rows.length
		? db.select({ messageId: outboundJobs.messageId, scheduledAt: outboundJobs.scheduledAt, deliveryStatus: outboundJobs.status, deliveryError: outboundJobs.error }).from(outboundJobs)
			.where(and(inIdSet(outboundJobs.messageId, rows.map(row => row.id)), inArray(outboundJobs.status, ["queued", "sending", "failed", "unknown"]), isNotNull(outboundJobs.scheduledAt)))
		: Promise.resolve([]);
	const parties = new Map<string, string[]>();
	for (const row of rows) {
		const addresses = parties.get(row.userId) ?? [];
		addresses.push(row.fromAddr, getFirstEmailAddressEntry(row.toAddr));
		parties.set(row.userId, addresses);
	}
	const contactsPromise = Promise.all([...parties].map(async ([userId, addresses]) =>
		[userId, await getContactMaps(env, userId, addresses)] as const));
	const labelsPromise = groupByThread
		? getConversationLabels(db, keys, where).then(labels => labels.map(({ threadKey, ...label }) => ({ messageId: threadKey, ...label })))
		: getMessageLabels(db, rows.map(row => row.id));
	const [members, countRows, jobs, contactEntries, labels, attachmentCounts] = await Promise.all([
		timing.measure("members", membersPromise), timing.measure("threadCounts", threadCountsPromise), timing.measure("jobs", jobsPromise), timing.measure("contacts", contactsPromise), timing.measure("labels", labelsPromise),
		timing.measure("attachments", getListAttachmentCounts(db, rows, groupByThread, where)),
	]);
	timing.mark("metadata");
	for (const member of members) {
		const ids = threadMessageIds.get(member.key) ?? [];
		ids.push(member.id); threadMessageIds.set(member.key, ids);
	}
	const threadCounts = new Map<string, { total: number; unread: number }>();
	for (const row of countRows) if (row.threadId) threadCounts.set(row.threadId, { total: row.total, unread: Number(row.unread ?? 0) });
	const scheduledByMessageId = new Map<string, { scheduledAt: string; deliveryStatus: string; deliveryError: string | null }>();
	for (const job of jobs) if (job.messageId && job.scheduledAt) scheduledByMessageId.set(job.messageId, { scheduledAt: job.scheduledAt.toISOString(), deliveryStatus: job.deliveryStatus, deliveryError: publicDeliveryError(job.deliveryError) });
	const contactMapsByUserId = new Map(contactEntries);
	const mailboxNameMap = new Map(
		accessibleMailboxes.map((mailbox) => [
			mailbox.id,
			mailbox.userId === user.id && tracksAccountIdentity(mailbox, user.email)
				? user.name
				: mailbox.displayName ?? mailbox.localPart,
		]),
	);
	const labelsByKey = new Map<string, Array<{ id: string; name: string; color: string }>>();
	for (const { messageId, ...label } of labels) {
		const assigned = labelsByKey.get(messageId) ?? [];
		assigned.push(label);
		labelsByKey.set(messageId, assigned);
	}
	const enrichedRows = rows.map(({ rawR2Key, ...message }) => {
		// Kept only for bounded server-side preview repair; never expose storage keys.
		void rawR2Key;
		const contactMap = contactMapsByUserId.get(message.userId)?.names;
		const avatarMap = contactMapsByUserId.get(message.userId)?.avatars;
		const accountName = message.mailboxId ? mailboxNameMap.get(message.mailboxId) : null;
		return {
			...message,
			attachmentCount: attachmentCounts.get(groupByThread ? message.threadId ?? message.id : message.id) ?? 0,
			fromContactHasAvatar: avatarMap?.get(normalizeEmailAddress(message.fromAddr)) ?? false,
			toContactHasAvatar: avatarMap?.get(normalizeEmailAddress(getFirstEmailAddressEntry(message.toAddr))) ?? false,
			labels: labelsByKey.get(groupByThread ? message.threadId ?? message.id : message.id) ?? [],
			snippet: needsSnippetRepair(message.snippet) ? cleanSnippetText(message.snippet) : message.snippet,
			...scheduledByMessageId.get(message.id),
			fromContactName:
				(message.direction === "outbound" ? accountName : null) ??
				contactMap?.get(normalizeEmailAddress(message.fromAddr)) ??
				null,
			toContactName: contactMap?.get(normalizeEmailAddress(getFirstEmailAddressEntry(message.toAddr))) ?? null,
			threadCount: (message.threadId && threadCounts.get(message.threadId)?.total) || 1,
			threadUnread: (message.threadId && threadCounts.get(message.threadId)?.unread) || 0,
			...(groupByThread
				? { threadMessageIds: threadMessageIds.get(message.threadId ?? message.id) ?? [message.id] }
				: {}),
		};
	});

	// Legacy preview repair reads bodies and writes derived snippets. Keep that
	// maintenance off the response path; new mail already has a readable preview.
	// Only the authorized visible page is considered, and repair remains bounded.
	if (rows.some(row => needsSnippetRepair(row.snippet))) {
		after(async () => { await repairVisiblePreviews(db, rows).catch(() => undefined); });
	}
	const last = rows.at(-1);
	const nextCursor = hasMore && last ? encodeMessageCursor(last) : null;
	return NextResponse.json({ messages: enrichedRows, total, limit, offset, nextCursor, grouped: groupByThread }, { headers: timing.headers() });
}
