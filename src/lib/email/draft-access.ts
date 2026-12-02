import { sql, type SQL } from "drizzle-orm";
import { messages } from "@/db/schema";

/**
 * A draft, and a composer template, belongs to the user who wrote it (`messages.userId`), even in a
 * shared mailbox that others may read. Every query that serves readers of a mailbox adds
 * `draftsVisibleTo`, and every lookup of one message by id treats `isOthersDraft` as missing.
 *
 * The rule follows the status: a draft its author moves out of Drafts (Trash, Archive) is visible to
 * the mailbox's readers again. Upstream keeps a `private_draft` flag for that case; this fork has no
 * such column yet.
 */

/** Bound parameters `draftsVisibleTo` adds to a statement. D1 allows 100, so batch sizes subtract it. */
export const DRAFT_FILTER_PARAMS = 1;

export function draftsVisibleTo(userId: string): SQL {
	// Only `status` and `id` of the outer row are read, so the covering indexes of the lists and
	// counts still cover; the author is looked up by primary key for the few drafts alone.
	// The statuses are literals so the filter costs one bound parameter.
	return sql`(${messages.status} NOT IN ('draft', 'template') OR EXISTS (SELECT 1 FROM "messages" "own" WHERE "own"."id" = ${messages.id} AND "own"."user_id" = ${userId}))`;
}

/** The same rule for a row that is already loaded. */
export function isOthersDraft(message: { status: string | null; userId: string | null }, userId: string): boolean {
	return (message.status === "draft" || message.status === "template") && message.userId !== userId;
}
