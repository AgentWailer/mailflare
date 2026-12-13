import { inIdSet } from "@/lib/db/id-set";
import { labelCondition } from "@/lib/mail-sorting/labels";
import { INBOX_CATEGORIES } from "@/lib/mail-sorting/categories";
import { NextResponse } from "next/server";
import { and, desc, eq, gt, inArray, isNull, lte, ne, or } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { scheduledMessageCondition } from "@/lib/email/scheduled";
import { draftsVisibleTo } from "@/lib/email/draft-access";
import { getDb } from "@/db";
import { messages } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { getMailboxAccessLevel, listAccessibleMailboxIds } from "@/lib/mailboxes/access";
import type { MessageFolder } from "@/hooks/types";
import type { MessageNavigationEntry } from "./types";
import { messageListFilterConditions } from "@/lib/messages/list-filter";
import { getRequestTimeZone } from "@/lib/time/utils";
import { loadNavigationWindow } from "@/lib/messages/navigation-window";
import { requestTiming } from "@/lib/server-timing";

const folders: MessageFolder[] = ["inbox", "promotions", "social", "invoices", "orders", "starred", "all", "snoozed", "sent", "scheduled", "archived", "spam", "trash"];

export async function GET(request: Request) {
	const timing = requestTiming();
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

	const params = new URL(request.url).searchParams;
	const folder = params.get("folder") as MessageFolder | null;
	if (!folder || !folders.includes(folder)) {
		return NextResponse.json({ error: "Invalid folder" }, { status: 400 });
	}

	const mailboxId = params.get("mailboxId");
	const folderId = params.get("folderId");
	const grouped = params.get("group") === "thread";
	const db = getDb(env);
	const conditions: SQL[] = [];
	if (mailboxId) {
		const access = await getMailboxAccessLevel(db, user, mailboxId);
		if (!access?.canRead) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
		conditions.push(eq(messages.mailboxId, mailboxId));
	} else {
		const accessibleIds = await listAccessibleMailboxIds(db, user);
		conditions.push(accessibleIds.length > 0
			? inIdSet(messages.mailboxId, accessibleIds)
			: eq(messages.userId, user.id));
	}

	const query = params.get("q")?.trim();
	if (query) {
		conditions.push(...messageListFilterConditions(db, new URLSearchParams({ q: query }), getRequestTimeZone(request, user.timeZone), user.id));
	} else {
		if (folder === "inbox" || folder === "promotions" || folder === "social" || folder === "invoices" || folder === "orders") {
			conditions.push(eq(messages.direction, "inbound"));
			conditions.push(folderId ? inArray(messages.status,["received","archived"]) : eq(messages.status, "received"));
			if (!folderId) {
				conditions.push(folder === "inbox" ? inArray(messages.category, INBOX_CATEGORIES) : eq(messages.category,folder));
				if(folder === "inbox") conditions.push(isNull(messages.folderId));
				conditions.push(or(isNull(messages.snoozedUntil), lte(messages.snoozedUntil, new Date()))!);
			}
		} else if (folder === "all") {
			conditions.push(eq(messages.direction, "inbound"), ne(messages.status, "template"));
		} else if (folder === "starred") {
			conditions.push(eq(messages.starred, true));
		} else if (folder === "snoozed") {
			conditions.push(eq(messages.status, "received"));
			conditions.push(isNull(messages.folderId));
			conditions.push(gt(messages.snoozedUntil, new Date()));
		} else if (folder === "sent") {
			conditions.push(eq(messages.direction, "outbound"));
			conditions.push(eq(messages.status, "sent"));
		} else if (folder === "scheduled") {
			conditions.push(scheduledMessageCondition(db));
		} else {
			conditions.push(eq(messages.status, folder));
		}
		if (folderId) conditions.push(labelCondition(folderId));
		conditions.push(draftsVisibleTo(user.id));
	}
	if (params.get("read") === "unread") conditions.push(eq(messages.read, false));
	if (params.get("read") === "read") conditions.push(eq(messages.read, true));

	timing.mark("auth_scope");
	const messageId = params.get("messageId");
	if (messageId) {
		if (messageId.length > 200) return NextResponse.json({ error: "Invalid message" }, { status: 400 });
		const navigation = await loadNavigationWindow(db, and(...conditions)!, messageId, grouped);
		timing.mark("navigation");
		return NextResponse.json({ messages: [], navigation }, { headers: { ...timing.headers(), "Cache-Control": "private, no-store" } });
	}
	// Compatibility for older clients; current readers always request a bounded window.
	const rows = await db.select({
		id: messages.id,
		read: messages.read,
		direction: messages.direction,
		threadId: messages.threadId,
	}).from(messages).where(and(...conditions)).orderBy(desc(messages.createdAt), desc(messages.id));

	const entries: MessageNavigationEntry[] = [];
	if (grouped) {
		const byThread = new Map<string, MessageNavigationEntry>();
		for (const row of rows) {
			const key = row.threadId ?? row.id;
			const unread = row.direction === "inbound" && !row.read;
			const existing = byThread.get(key);
			if (existing) existing.unread ||= unread;
			else byThread.set(key, { id: row.id, unread });
		}
		entries.push(...byThread.values());
	} else {
		entries.push(...rows.map((row) => ({ id: row.id, unread: row.direction === "inbound" && !row.read })));
	}

	return NextResponse.json({ messages: entries });
}
