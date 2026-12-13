import { groupedCounts, missingSummary } from "@/lib/messages/mail-summaries";
import { inIdSet } from "@/lib/db/id-set";
import { requestTiming } from "@/lib/server-timing";
import { and, count, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { folders, messages } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { scheduledMessageCondition } from "@/lib/email/scheduled";
import { draftsVisibleTo } from "@/lib/email/draft-access";
import { buildLabelCounts, buildMessageCounts } from "./utils";
import { labelFoldersQuery, messageLabelSet } from "./label-counts";
import { getMailboxAccessLevel, listAccessibleMailboxIds } from "@/lib/mailboxes/access";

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
	const db = getDb(env);
	const conditions: SQL[] = [];
	// Folders whose labels can count: those of the counted mailboxes (all folders in the rare
	// fallback by author, where a label still has to match its message's mailbox).
	let countedIds = mailboxId ? [mailboxId] : [];
	let folderScope: SQL | undefined;

	if (mailboxId) {
		const access = await getMailboxAccessLevel(db, user, mailboxId);
		if (!access?.canRead) {
			return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
		}
		conditions.push(eq(messages.mailboxId, mailboxId));
		folderScope = eq(folders.mailboxId, mailboxId);
	} else {
		const accessibleMailboxIds = await listAccessibleMailboxIds(db, user);
		if (accessibleMailboxIds.length > 0) {
			countedIds = accessibleMailboxIds;
			conditions.push(inIdSet(messages.mailboxId, accessibleMailboxIds));
			folderScope = inIdSet(folders.mailboxId, accessibleMailboxIds);
		} else {
			conditions.push(eq(messages.userId, user.id));
		}
	}

	// Another user's drafts and templates are not counted, even in a shared mailbox.
	conditions.push(draftsVisibleTo(user.id));
	timing.mark("access");
	const rowsQuery = db
		.select({
			mailboxId: messages.mailboxId,
			folderId: messages.folderId,
			category: messages.category,
			direction: messages.direction,
			status: messages.status,
			read: messages.read,
			starred: messages.starred,
			snoozedUntil: messages.snoozedUntil,
			labels: messageLabelSet,
			total: count(),
		})
		.from(messages)
		.where(and(...conditions))
		// The label set first: most messages share the folder columns, so sorting compares less.
		.groupBy(
			sql`"labels"`,
			messages.mailboxId,
			messages.folderId,
			messages.category,
			messages.direction,
			messages.status,
			messages.read,
			messages.starred,
			messages.snoozedUntil,
		);

	const scheduledQuery = db
		.select({ total: count() })
		.from(messages)
		.where(and(...conditions, scheduledMessageCondition(db)));
	// One D1 round trip and one consistent snapshot for the independent tallies.
	const foldersQuery = labelFoldersQuery(db, folderScope);
	const scan = () => db.batch([rowsQuery, scheduledQuery, foldersQuery]);
	const [rows, [scheduledRow], labelFolders] = countedIds.length
		? await db.batch([groupedCounts(db, countedIds, user.id), scheduledQuery, foldersQuery]).catch(error => {
			if (missingSummary(error)) return scan();
			throw error;
		})
		: await scan();
	timing.mark("counts");
	const counts = buildMessageCounts(rows);
	counts.customFolders = buildLabelCounts(rows, labelFolders);
	counts.folders.scheduled.total = scheduledRow?.total ?? 0;

	return NextResponse.json({ counts }, { headers: timing.headers() });
}
