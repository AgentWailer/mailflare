import { inArray } from "drizzle-orm";
import { jmapMailboxRevisions } from "@/db/schema";
import { listJmapMailboxes } from "./access";
import type { JmapContext } from "./types";

/** A cheap change signal for the stream; every message and folder write bumps a mailbox revision. */
export async function getJmapRevision(ctx: JmapContext): Promise<string> {
	const mailboxes = await listJmapMailboxes(ctx);
	const ids = mailboxes.map((mailbox) => mailbox.id);
	if (ids.length === 0) return "[]";
	const revisions = new Map<string, number>();
	// D1's 100-parameter cap splits a long list; the chunks are independent, so they are asked together.
	const chunks: string[][] = [];
	for (let offset = 0; offset < ids.length; offset += 100) chunks.push(ids.slice(offset, offset + 100));
	const results = await Promise.all(chunks.map((chunk) => ctx.db
		.select({ mailboxId: jmapMailboxRevisions.mailboxId, revision: jmapMailboxRevisions.revision })
		.from(jmapMailboxRevisions)
		.where(inArray(jmapMailboxRevisions.mailboxId, chunk))));
	for (const row of results.flat()) revisions.set(row.mailboxId, row.revision);
	return JSON.stringify(mailboxes.map((mailbox) => [mailbox.id, mailbox.permission, mailbox.localPart, mailbox.hostname, mailbox.displayName, revisions.get(mailbox.id) ?? 0]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
}
