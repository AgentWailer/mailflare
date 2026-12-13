import { groupedCounts, missingSummary } from "@/lib/messages/mail-summaries";
import { queryPage } from "./query-page";
import { inIdSet } from "@/lib/db/id-set";
import { isPrimaryInboxMail } from "@/lib/mail-sorting/categories";
import { labelCondition } from "@/lib/mail-sorting/labels";
import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { folders, messages, messageLabels } from "@/db/schema";
import { newId } from "@/lib/ids";
import { draftsVisibleTo } from "@/lib/email/draft-access";
import { JmapError } from "./errors";
import {
	decodeMailboxRef,
	encodeMailboxRef,
	roleToStatus,
	SYSTEM_ROLES,
} from "./ids";
import { getMailboxState } from "./state";
import type {
	AccessibleMailbox,
	JmapContext,
	JmapMethodHandler,
	SystemRole,
} from "./types";
import { listFoldersByMailbox, listJmapMailboxes } from "./access";
import { cachedForState } from "./state-cache";

const ROLE_NAMES: Record<SystemRole, string> = {
	inbox: "Inbox",
	sent: "Sent",
	drafts: "Drafts",
	archive: "Archive",
	junk: "Spam",
	trash: "Trash",
};
const ROLE_ORDER: Record<SystemRole, number> = {
	inbox: 1,
	drafts: 2,
	sent: 3,
	archive: 4,
	junk: 5,
	trash: 6,
};

type Counts = { total: number; unread: number };

/**
 * Per-mailbox tallies in one pass: rows grouped by (mailbox, status, folder)
 * are folded into the JMAP Mailbox each combination belongs to.
 */
async function loadCounts(
	ctx: JmapContext,
	mailboxIds: string[],
): Promise<Map<string, Counts>> {
	const result = new Map<string, Counts>();
	if (mailboxIds.length === 0) return result;
	// Cache raw groups across idle polls. Fold per request because snoozes end with time.
	const { rows, labelCounts } = await cachedForState(ctx, `mailbox-counts\n${[...mailboxIds].sort().join(",")}`, () => scanCounts(ctx, mailboxIds));

	const add = (key: string, row: { total: number; unread: number }) => {
		const current = result.get(key) ?? { total: 0, unread: 0 };
		result.set(key, {
			total: current.total + row.total,
			unread: current.unread + Number(row.unread ?? 0),
		});
	};
	for (const row of rows) {
		if (!row.mailboxId) continue;
		add(encodeMailboxRef({ kind: "account", mailboxId: row.mailboxId }), row);
		if (
			row.direction === "inbound" && row.status === "received" &&
			(row.category === "promotions" || row.category === "social" || row.category === "invoices" || row.category === "orders")
		) {
			add(
				encodeMailboxRef({
					kind: "category",
					mailboxId: row.mailboxId,
					category: row.category,
				}),
				row,
			);
		}
		if (row.status === "received" && !isPrimaryInboxMail(row)) continue;
		if (row.folderId && row.status === "received") {
			continue;
		}
		const role = statusRole(row.status);
		if (role)
			add(
				encodeMailboxRef({ kind: "role", mailboxId: row.mailboxId, role }),
				row,
			);
	}
	for (const row of labelCounts)
		if (row.mailboxId)
			add(
				encodeMailboxRef({
					kind: "folder",
					mailboxId: row.mailboxId,
					folderId: row.folderId,
				}),
				row,
			);
	return result;
}

const labelledStatuses = new Set(["received", "archived", "sent", "draft", "queued", "failed"]);

async function scanCounts(ctx: JmapContext, mailboxIds: string[]) {
	try {
		const groups = await groupedCounts(ctx.db, mailboxIds, ctx.auth.userId);
		const labelCounts: (Counts & { mailboxId: string; folderId: string })[] = [];
		const rows = groups.map(({ read, labels, ...group }) => {
			const unread = group.direction === "inbound" && !read ? group.total : 0;
			// Folder keys include the owning mailbox. Only keys returned by
			// listFoldersByMailbox for that mailbox are exposed in Mailbox/get.
			if (labelledStatuses.has(group.status)) {
				for (const folderId of JSON.parse(labels) as string[]) {
					labelCounts.push({ mailboxId: group.mailboxId, folderId, total: group.total, unread });
				}
			}
			return { ...group, unread };
		});
		return { rows, labelCounts };
	} catch (error) {
		if (!missingSummary(error)) throw error;
	}
	// Before 0090, read the source records directly.
	const [rows, labelCounts] = await Promise.all([ctx.db
		.select({
			mailboxId: messages.mailboxId,
			direction: messages.direction,
			status: messages.status,
			folderId: messages.folderId,
			category: messages.category,
			snoozedUntil: messages.snoozedUntil,
			total: count(),
			unread: sql<number>`sum(case when ${messages.read} = 0 and ${messages.direction} = 'inbound' then 1 else 0 end)`,
		})
		.from(messages)
		// Other users' drafts stay out of the counts too (draft-access.ts); the cache key carries the user.
		.where(and(inIdSet(messages.mailboxId, mailboxIds), draftsVisibleTo(ctx.auth.userId)))
		.groupBy(
			messages.mailboxId,
			messages.direction,
			messages.status,
			messages.folderId,
			messages.category,
			messages.snoozedUntil,
		),
	ctx.db
		.select({
			mailboxId: messages.mailboxId,
			folderId: messageLabels.folderId,
			total: count(),
			unread: sql<number>`sum(case when ${messages.read}=0 and ${messages.direction}='inbound' then 1 else 0 end)`,
		})
		.from(messageLabels)
		.innerJoin(messages, eq(messageLabels.messageId, messages.id))
		.innerJoin(folders, eq(folders.id, messageLabels.folderId))
		.where(
			and(
				inIdSet(messages.mailboxId, mailboxIds),
				draftsVisibleTo(ctx.auth.userId),
				eq(folders.mailboxId, messages.mailboxId),
				inArray(messages.status, [
					"received",
					"archived",
					"sent",
					"draft",
					"queued",
					"failed",
				]),
			),
		)
		.groupBy(messages.mailboxId, messageLabels.folderId),
	]);
	return { rows, labelCounts };
}

function statusRole(status: string): SystemRole | null {
	for (const role of SYSTEM_ROLES)
		if (roleToStatus(role) === status) return role;
	if (status === "queued" || status === "failed") return "sent";
	return null;
}

function rights(mailbox: AccessibleMailbox, system: boolean) {
	const canWrite = mailbox.permission !== "read_only";
	const canSend =
		mailbox.permission === "send_as" ||
		mailbox.permission === "send_on_behalf" ||
		mailbox.permission === "full_access";
	return {
		mayReadItems: true,
		mayAddItems: canWrite,
		mayRemoveItems: canWrite,
		maySetSeen: canWrite,
		maySetKeywords: canWrite,
		mayCreateChild: mailbox.permission === "full_access",
		mayRename: !system && mailbox.permission === "full_access",
		mayDelete: !system && mailbox.permission === "full_access",
		maySubmit: canSend,
	};
}

/** Every Mailbox object visible to the account. */
export async function buildAllMailboxes(ctx: JmapContext) {
	const accessible = await listJmapMailboxes(ctx);
	const ids = accessible.map((row) => row.id);
	const [foldersByMailbox, counts] = await Promise.all([
		listFoldersByMailbox(ctx, ids),
		loadCounts(ctx, ids),
	]);
	const list: Array<Record<string, unknown>> = [];
	let sortBase = 0;

	for (const mailbox of accessible) {
		const address = `${mailbox.localPart}@${mailbox.hostname}`;
		const accountId = encodeMailboxRef({
			kind: "account",
			mailboxId: mailbox.id,
		});
		const accountCounts = counts.get(accountId) ?? { total: 0, unread: 0 };
		list.push({
			id: accountId,
			name: mailbox.displayName
				? `${mailbox.displayName} <${address}>`
				: address,
			parentId: null,
			role: null,
			sortOrder: sortBase,
			totalEmails: accountCounts.total,
			unreadEmails: accountCounts.unread,
			totalThreads: accountCounts.total,
			unreadThreads: accountCounts.unread,
			myRights: rights(mailbox, true),
			isSubscribed: true,
		});
		for (const role of SYSTEM_ROLES) {
			const id = encodeMailboxRef({
				kind: "role",
				mailboxId: mailbox.id,
				role,
			});
			const c = counts.get(id) ?? { total: 0, unread: 0 };
			list.push({
				id,
				name: ROLE_NAMES[role],
				parentId: accountId,
				role,
				sortOrder: sortBase + ROLE_ORDER[role],
				totalEmails: c.total,
				unreadEmails: role === "inbox" ? c.unread : 0,
				totalThreads: c.total,
				unreadThreads: role === "inbox" ? c.unread : 0,
				myRights: rights(mailbox, true),
				isSubscribed: true,
			});
		}
		for (const category of ["promotions", "social", "invoices", "orders"] as const) {
			const id = encodeMailboxRef({
				kind: "category",
				mailboxId: mailbox.id,
				category,
			});
			const c = counts.get(id) ?? { total: 0, unread: 0 };
			list.push({
				id,
				name: ({promotions:"Promotions",social:"Social",invoices:"Invoices",orders:"Orders"})[category],
				parentId: accountId,
				role: null,
				sortOrder: sortBase + 7,
				totalEmails: c.total,
				unreadEmails: c.unread,
				totalThreads: c.total,
				unreadThreads: c.unread,
				myRights: rights(mailbox, true),
				isSubscribed: true,
			});
		}
		for (const folder of foldersByMailbox.get(mailbox.id) ?? []) {
			const id = encodeMailboxRef({
				kind: "folder",
				mailboxId: mailbox.id,
				folderId: folder.id,
			});
			const c = counts.get(id) ?? { total: 0, unread: 0 };
			list.push({
				id,
				name: folder.name,
				parentId: accountId,
				role: null,
				sortOrder: sortBase + 10,
				totalEmails: c.total,
				unreadEmails: c.unread,
				totalThreads: c.total,
				unreadThreads: c.unread,
				myRights: rights(mailbox, false),
				isSubscribed: true,
			});
		}
		sortBase += 100;
	}
	return list;
}

export const mailboxGet: JmapMethodHandler = async (ctx, args) => {
	const all = await buildAllMailboxes(ctx);
	const ids = args.ids as string[] | null | undefined;
	const properties = args.properties as string[] | null | undefined;
	const wanted = ids
		? all.filter((item) => ids.includes(item.id as string))
		: all;
	const found = new Set(wanted.map((item) => item.id as string));
	return {
		accountId: ctx.accountId,
		state: await getMailboxState(ctx),
		list: wanted.map((item) => pick(item, properties)),
		notFound: ids ? ids.filter((id) => !found.has(id)) : [],
	};
};

export const mailboxQuery: JmapMethodHandler = async (ctx, args) => {
	const all = await buildAllMailboxes(ctx);
	const filter = (args.filter ?? {}) as {
		parentId?: string | null;
		name?: string;
		role?: string | null;
		hasAnyRole?: boolean;
	};
	let rows = all;
	if (filter.parentId !== undefined)
		rows = rows.filter((item) => item.parentId === filter.parentId);
	if (filter.name)
		rows = rows.filter((item) =>
			String(item.name).toLowerCase().includes(filter.name!.toLowerCase()),
		);
	if (filter.role !== undefined)
		rows = rows.filter((item) => item.role === filter.role);
	if (filter.hasAnyRole !== undefined)
		rows = rows.filter((item) => (item.role !== null) === filter.hasAnyRole);
	rows = [...rows].sort((a, b) => Number(a.sortOrder) - Number(b.sortOrder));
	const { anchor, anchorOffset, position: requested, limit } = queryPage(args, rows.length);
	let position = requested < 0 ? Math.max(0, rows.length + requested) : requested;
	if (anchor != null) {
		const index = rows.findIndex(row => row.id === anchor);
		if (index < 0) return { type: "anchorNotFound" };
		position = Math.max(0, index + anchorOffset);
	}
	return {
		accountId: ctx.accountId,
		queryState: await getMailboxState(ctx),
		canCalculateChanges: false,
		position,
		ids: rows.slice(position, position + limit).map((item) => item.id),
		...(args.calculateTotal === true ? { total: rows.length } : {}),
	};
};

export const mailboxChanges: JmapMethodHandler = async () => {
	return {
		type: "cannotCalculateChanges",
		description: "Mailbox change history is not kept; run Mailbox/get again.",
	};
};

/** Folders can be created, renamed and removed; system mailboxes cannot. */
async function isFolderOf(ctx: JmapContext, folderId: string, mailboxId: string): Promise<boolean> {
	const [folder] = await ctx.db
		.select({ id: folders.id })
		.from(folders)
		.where(and(eq(folders.id, folderId), eq(folders.mailboxId, mailboxId)))
		.limit(1);
	return !!folder;
}

export const mailboxSet: JmapMethodHandler = async (ctx, args) => {
	const oldState = await getMailboxState(ctx);
	if (args.ifInState && args.ifInState !== oldState)
		return { type: "stateMismatch" };
	const accessible = await listJmapMailboxes(ctx);
	const created: Record<string, unknown> = {};
	const notCreated: Record<string, unknown> = {};
	const updated: Record<string, null> = {};
	const notUpdated: Record<string, unknown> = {};
	const destroyed: string[] = [];
	const notDestroyed: Record<string, unknown> = {};

	for (const [creationId, value] of Object.entries(
		(args.create ?? {}) as Record<string, Record<string, unknown>>,
	)) {
		const parent =
			typeof value.parentId === "string"
				? decodeMailboxRef(value.parentId)
				: null;
		const name = typeof value.name === "string" ? value.name.trim() : "";
		const mailbox =
			parent && accessible.find((row) => row.id === parent.mailboxId);
		if (
			!parent ||
			parent.kind !== "account" ||
			!mailbox ||
			mailbox.permission !== "full_access"
		) {
			notCreated[creationId] = {
				type: "invalidProperties",
				properties: ["parentId"],
				description: "Folders live directly under a mailbox",
			};
			continue;
		}
		if (!name || name.length > 80) {
			notCreated[creationId] = {
				type: "invalidProperties",
				properties: ["name"],
			};
			continue;
		}
		const id = newId("fld");
		try {
			await ctx.db
				.insert(folders)
				.values({ id, userId: mailbox.userId, mailboxId: mailbox.id, name });
		} catch {
			notCreated[creationId] = {
				type: "invalidProperties",
				properties: ["name"],
				description: "A folder with that name already exists",
			};
			continue;
		}
		const jmapId = encodeMailboxRef({
			kind: "folder",
			mailboxId: mailbox.id,
			folderId: id,
		});
		ctx.createdIds[creationId] = jmapId;
		created[creationId] = {
			id: jmapId,
			role: null,
			sortOrder: 0,
			totalEmails: 0,
			unreadEmails: 0,
			totalThreads: 0,
			unreadThreads: 0,
			isSubscribed: true,
		};
	}

	for (const [id, patch] of Object.entries(
		(args.update ?? {}) as Record<string, Record<string, unknown>>,
	)) {
		const ref = decodeMailboxRef(id);
		const mailbox = ref && accessible.find((row) => row.id === ref.mailboxId);
		if (!ref || !mailbox) {
			notUpdated[id] = { type: "notFound" };
			continue;
		}
		const keys = Object.keys(patch).filter(
			(key) => key !== "isSubscribed" && key !== "sortOrder",
		);
		if (ref.kind !== "folder") {
			notUpdated[id] = keys.length
				? {
						type: "forbidden",
						description: "System mailboxes cannot be changed",
					}
				: undefined!;
			if (!keys.length) updated[id] = null;
			continue;
		}
		if (keys.some((key) => key !== "name")) {
			notUpdated[id] = {
				type: "invalidProperties",
				properties: keys.filter((key) => key !== "name"),
			};
			continue;
		}
		// The folder id comes from the client: it must be a folder of the mailbox the permission is checked on.
		if (!(await isFolderOf(ctx, ref.folderId, mailbox.id))) {
			notUpdated[id] = { type: "notFound" };
			continue;
		}
		// Renaming needs full_access, as creating and destroying do (and canManage over REST).
		if (keys.length && mailbox.permission !== "full_access") {
			notUpdated[id] = { type: "forbidden" };
			continue;
		}
		if (typeof patch.name === "string" && patch.name.trim()) {
			await ctx.db
				.update(folders)
				.set({ name: patch.name.trim() })
				.where(
					and(eq(folders.id, ref.folderId), eq(folders.mailboxId, mailbox.id)),
				);
		}
		updated[id] = null;
	}

	for (const id of (args.destroy ?? []) as string[]) {
		const ref = decodeMailboxRef(id);
		const mailbox = ref && accessible.find((row) => row.id === ref.mailboxId);
		if (!ref || !mailbox) {
			notDestroyed[id] = { type: "notFound" };
			continue;
		}
		if (ref.kind !== "folder" || mailbox.permission !== "full_access") {
			notDestroyed[id] = { type: "forbidden" };
			continue;
		}
		// The permission was checked on the mailbox in the id, so the folder must belong to it.
		if (!(await isFolderOf(ctx, ref.folderId, mailbox.id))) {
			notDestroyed[id] = { type: "notFound" };
			continue;
		}
		const inFolder = and(eq(messages.mailboxId, mailbox.id), labelCondition(ref.folderId));
		if (args.onDestroyRemoveEmails) {
			await ctx.db
				.update(messages)
				.set({ status: "trash", folderId: null })
				.where(inFolder);
		} else {
			const [inUse] = await ctx.db
				.select({ n: count() })
				.from(messages)
				.where(
					and(inFolder, isNull(messages.snoozedUntil)),
				);
			if ((inUse?.n ?? 0) > 0) {
				notDestroyed[id] = { type: "mailboxHasEmail" };
				continue;
			}
		}
		await ctx.db
			.delete(folders)
			.where(
				and(eq(folders.id, ref.folderId), eq(folders.mailboxId, mailbox.id)),
			);
		destroyed.push(id);
	}

	return {
		accountId: ctx.accountId,
		oldState,
		newState: await getMailboxState(ctx),
		created,
		updated,
		destroyed,
		notCreated,
		notUpdated,
		notDestroyed,
	};
};

export function pick(
	item: Record<string, unknown>,
	properties: string[] | null | undefined,
): Record<string, unknown> {
	if (!properties) return item;
	const result: Record<string, unknown> = { id: item.id };
	for (const key of properties) if (key in item) result[key] = item[key];
	return result;
}

export function ensureJmapError(error: unknown): never {
	if (error instanceof JmapError) throw error;
	throw error;
}
