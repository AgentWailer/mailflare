import type { MessageCounts, MessageFolder } from "@/hooks/types";
import type { messages } from "@/db/schema";

export type MessageCountRow = Pick<
	typeof messages.$inferSelect,
	"mailboxId" | "folderId" | "direction" | "status" | "read" | "starred" | "snoozedUntil"
> & {
	total?: number;
	category?: "primary" | "promotions" | "social" | "invoices" | "orders";
	/** JSON array of the folder ids the message is labelled with (`messageLabelSet`). */
	labels?: string | null;
};

export type LabelFolder = { id: string; mailboxId: string };

export type FolderAccumulator = MessageCounts["folders"];

export type CountableFolder = MessageFolder | null;
