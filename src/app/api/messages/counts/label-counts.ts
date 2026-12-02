import { sql, type SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { folders } from "@/db/schema";

/**
 * The labels of the counted message, as a JSON array of folder ids (`[]` without labels).
 *
 * The folder counts already read every message of the mailbox once from `messages_counts_cover_idx`.
 * Grouping those rows by the label set as well gives the label counts from the same pass: one lookup
 * in `message_labels_unique` per message, instead of a second pass over the mailbox that also looked
 * up `folders` for every label (about 528,000 rows read per call on 73,800 messages, against about
 * 320,000 for both counts now). `buildLabelCounts` applies the label rules to the grouped rows.
 */
// Written out because Drizzle drops the table names of columns in a one-table select, and an
// unqualified "id" would then depend on message_labels never having such a column.
export const messageLabelSet = sql<string>`(select json_group_array("message_labels"."folder_id") from "message_labels" where "message_labels"."message_id" = "messages"."id")`.as("labels");

/** The folders a label count may belong to; a label only counts on a message of its own mailbox. */
export function labelFoldersQuery(db: AppDatabase, scope: SQL | undefined) {
	return db.select({ id: folders.id, mailboxId: folders.mailboxId }).from(folders).where(scope);
}
