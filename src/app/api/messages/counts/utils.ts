import type { MessageCounts, MessageFolder } from "@/hooks/types";
import type { CountableFolder, LabelFolder, MessageCountRow } from "./types";
import { isPrimaryInboxMail } from "@/lib/mail-sorting/categories";

export function getMessageFolder(row: MessageCountRow): CountableFolder {
	if (row.snoozedUntil && row.snoozedUntil > new Date()) return "snoozed";
	if (row.status === "trash") return "trash";
	if (row.status === "spam") return "spam";
	if (row.status === "archived") return "archived";
	if (row.direction === "inbound" && row.status === "received" ) {
		if(row.category === "promotions" || row.category === "social" || row.category === "invoices" || row.category === "orders") return row.category;
		if(!row.folderId) return "inbox";
	}
	if (row.direction === "outbound" && row.status === "sent") return "sent";
	if (row.direction === "outbound" && row.status === "draft") return "drafts";
	return null;
}

export function createEmptyFolderCounts(): MessageCounts["folders"] {
	return {
		inbox: { total: 0, unread: 0 },
		promotions: { total: 0, unread: 0 },
		social: { total: 0, unread: 0 },
		invoices: { total: 0, unread: 0 },
		orders: { total: 0, unread: 0 },
		starred: { total: 0, unread: 0 },
		all: { total: 0, unread: 0 },
		snoozed: { total: 0, unread: 0 },
		sent: { total: 0, unread: 0 },
		scheduled: { total: 0, unread: 0 },
		drafts: { total: 0, unread: 0 },
		archived: { total: 0, unread: 0 },
		spam: { total: 0, unread: 0 },
		trash: { total: 0, unread: 0 },
	};
}

export function buildMessageCounts(rows: MessageCountRow[]): MessageCounts {
	const folders = createEmptyFolderCounts();
	const customFolders: MessageCounts["customFolders"] = {};
	const mailboxMap = new Map<string, { mailboxId: string; total: number; unread: number; inbox: number }>();

	for (const row of rows) {
		const weight = row.total ?? 1;
		const folder = getMessageFolder(row);
		const inInbox = isPrimaryInboxMail(row);
		const unread = row.direction === "inbound" && !row.read;
		if (row.direction === "inbound" && row.status !== "template") {
			folders.all.total += weight;
			if (unread) folders.all.unread += weight;
		}
		if (row.starred) {
			folders.starred.total += weight;
			if (unread) folders.starred.unread += weight;
		}
		if (folder) {
			folders[folder].total += weight;
			if (unread) folders[folder].unread += weight;
		}
		if (inInbox && folder !== "inbox") {
			folders.inbox.total += weight;
			if (unread) folders.inbox.unread += weight;
		}

		if (row.folderId) {
			const folderCount = customFolders[row.folderId] ?? { total: 0, unread: 0 };
			folderCount.total += weight;
			if (unread) folderCount.unread += weight;
			customFolders[row.folderId] = folderCount;
		}

		if (!row.mailboxId) continue;

		const mailboxCount = mailboxMap.get(row.mailboxId) ?? {
			mailboxId: row.mailboxId,
			total: 0,
			unread: 0,
			inbox: 0,
		};
		mailboxCount.total += weight;
		if (unread) mailboxCount.unread += weight;
		if (inInbox) mailboxCount.inbox += weight;
		mailboxMap.set(row.mailboxId, mailboxCount);
	}

	return {
		folders,
		customFolders,
		mailboxes: Array.from(mailboxMap.values()),
	};
}

/** Statuses whose messages a label does not count. */
const LABEL_EXCLUDED_STATUSES = new Set(["spam", "trash", "template"]);

/**
 * Label counts from the grouped count rows: a label counts a message of its own mailbox that is not
 * in spam, trash or a template, and as unread when it is inbound and unread. The rows already carry
 * the scope and the draft visibility, so this is the former join over `message_labels` and `folders`.
 * A label of a folder outside `labelFolders` or of another mailbox is not counted.
 */
export function buildLabelCounts(rows: MessageCountRow[], labelFolders: LabelFolder[]): MessageCounts["customFolders"] {
	const folderMailbox = new Map(labelFolders.map((folder) => [folder.id, folder.mailboxId]));
	const counts = new Map<string, { total: number; unread: number }>();
	for (const row of rows) {
		if (!row.labels || row.labels === "[]" || !row.mailboxId || LABEL_EXCLUDED_STATUSES.has(row.status ?? "")) continue;
		const weight = row.total ?? 1;
		const unread = row.direction === "inbound" && !row.read;
		for (const folderId of JSON.parse(row.labels) as string[]) {
			if (folderMailbox.get(folderId) !== row.mailboxId) continue;
			const count = counts.get(folderId) ?? { total: 0, unread: 0 };
			count.total += weight;
			if (unread) count.unread += weight;
			counts.set(folderId, count);
		}
	}
	// Keys in folder id order, as the former GROUP BY returned them.
	return Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function getFolderLabelCount(folder: MessageFolder, counts: MessageCounts["folders"]) {
	return counts[folder].unread;
}
