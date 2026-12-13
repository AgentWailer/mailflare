import { queryPage } from "./query-page";
import { inIdSet } from "@/lib/db/id-set";
import { paperlessOutbox, enqueuePaperlessMessage } from "@/lib/paperless/jobs";
import { getMessageLabels, validLabelIds } from "@/lib/mail-sorting/labels";
import { and, asc, count, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { messages } from "@/db/schema";
import { newId } from "@/lib/ids";
import { buildSnippet, parseRawMime } from "@/lib/email/parse";
import { getAuthorizedSenderAddress } from "@/lib/email/sender";
import { joinEmailAddressList } from "@/lib/email/address";
import { resolveThreadId } from "@/lib/email/threading";
import { storeMessageAttachments } from "@/lib/email/attachments";
import { deleteMessageWithObjects } from "@/lib/email/message-cleanup";
import { DRAFT_FILTER_PARAMS, draftsVisibleTo, isOthersDraft } from "@/lib/email/draft-access";
import { LIMITS, KEYWORD_FLAGGED, KEYWORD_SEEN } from "./constants";
import { JmapError, invalidArguments } from "./errors";
import { decodeBlobId, decodeMailboxRef, roleToStatus } from "./ids";
import {
	buildEmailObject,
	loadAttachmentsByMessage,
	resolveHeaderProperty,
} from "./email-objects";
import {
	importFlags,
	parseReceivedAt,
	resolveDraftsMailbox,
} from "./email-import-utils";
import { filterToSql, mailboxRefCondition, sortToSql } from "./email-query";
import { getEmailState } from "./state";
import { listAccessibleMailboxIdSet, listJmapMailboxes } from "./access";
import { deleteUpload, readUpload, storeRawDraftMime } from "./blobs";
import type {
	Comparator,
	EmailAddressObject,
	Filter,
	JmapContext,
	JmapMethodHandler,
	JmapSetError,
} from "./types";
import type { AttachmentContent } from "@/lib/email/attachment-types";

type MessageRow = typeof messages.$inferSelect;

/** The columns a draft row is made of, shared by `Email/set` create and `Email/import`. */
type DraftRow = {
	replyTo?: string | null;
	headerMetadata?: string | null;
	mailboxId: string;
	fromAddr: string;
	toAddr: string;
	ccAddr: string | null;
	bccAddr: string | null;
	subject: string | null;
	textBody: string | null;
	htmlBody: string | null;
	inReplyTo: string | null;
	references: string | null;
	read?: boolean;
	starred?: boolean;
	threadId?: string | null;
	providerMessageId?: string | null;
	rawR2Key?: string | null;
	createdAt?: Date;
};

/** Insert a draft and return its id. Drafts are outbound mail that has not been sent. */
async function insertDraft(ctx: JmapContext, row: DraftRow): Promise<string> {
	const id = newId("msg");
	await ctx.db.insert(messages).values({
		id,
		userId: ctx.auth.userId,
		mailboxId: row.mailboxId,
		direction: "outbound",
		fromAddr: row.fromAddr,
		toAddr: row.toAddr,
		ccAddr: row.ccAddr,
		replyTo: row.replyTo ?? null,
		headerMetadata: row.headerMetadata ?? null,
		bccAddr: row.bccAddr,
		subject: row.subject,
		snippet: buildSnippet(row.textBody, row.htmlBody),
		textBody: row.textBody,
		htmlBody: row.htmlBody,
		status: "draft",
		read: row.read ?? true,
		starred: row.starred ?? false,
		inReplyTo: row.inReplyTo,
		references: row.references,
		threadId: row.threadId ?? null,
		providerMessageId: row.providerMessageId ?? null,
		rawR2Key: row.rawR2Key ?? null,
		...(row.createdAt ? { createdAt: row.createdAt } : {}),
	});
	return id;
}

async function scope(ctx: JmapContext) {
	const ids = Array.from(await listAccessibleMailboxIdSet(ctx));
	const mailboxScope = ids.length
		? inIdSet(messages.mailboxId, ids)
		: ctx.auth.mailboxIds
			? sql`1 = 0`
			: eq(messages.userId, ctx.auth.userId);
	// Other users' drafts and templates in a shared mailbox are private, as over REST.
	return { ids, condition: and(mailboxScope, draftsVisibleTo(ctx.auth.userId))! };
}

/**
 * Split scope and requested ids independently so even 100+ mailbox grants stay within D1's 100 parameters:
 * 50 mailbox ids, the draft filter and 49 message ids.
 */
async function scopedIdBatches(ctx: JmapContext, ids: string[]) {
 const accessible = [...await listAccessibleMailboxIdSet(ctx)];
 const scopes: SQL[] = [];
 for (let i = 0; i < accessible.length; i += 50) scopes.push(inArray(messages.mailboxId, accessible.slice(i, i + 50)));
 if (!scopes.length) scopes.push(ctx.auth.mailboxIds ? sql`1 = 0` : eq(messages.userId, ctx.auth.userId));
 const idBatch = 50 - DRAFT_FILTER_PARAMS;
 const unique = [...new Set(ids)];
 const batches: { condition: SQL; ids: string[] }[] = [];
 for (const condition of scopes) for (let i = 0; i < unique.length; i += idBatch) batches.push({ condition: and(condition, draftsVisibleTo(ctx.auth.userId))!, ids: unique.slice(i, i + idBatch) });
 return batches;
}

/**
 * The rows for `ids` that the key may read. Rows are fetched by primary key alone and the scope is applied
 * to what comes back: with the mailbox scope in the WHERE clause, SQLite without statistics walks the
 * `mailbox_id` index, which in a one-mailbox installation is the whole archive, to return a handful.
 */
export async function loadMessages(ctx: JmapContext, ids: string[]): Promise<MessageRow[]> {
 if (!ids.length) return [];
 const accessible = await listAccessibleMailboxIdSet(ctx);
 // The same rule as `scope()`: a key limited to mailboxes it no longer reaches sees nothing.
 // Another user's draft is missing to this key as well (draft-access.ts), as in `scopedIdBatches`.
	const inScope = (row: MessageRow) => !isOthersDraft(row, ctx.auth.userId)
		&& (accessible.size ? !!row.mailboxId && accessible.has(row.mailboxId) : !ctx.auth.mailboxIds && row.userId === ctx.auth.userId);
 // Callers key rows by id, so dedupe first: an id split over two batches would otherwise return its row twice.
 const unique = [...new Set(ids)];
 const rows: MessageRow[] = [];
 for (let offset = 0; offset < unique.length; offset += 100) {
  const found = await ctx.db.select().from(messages).where(inArray(messages.id, unique.slice(offset, offset + 100)));
  for (const row of found) if (inScope(row)) rows.push(row);
 }
 return rows;
}

export const emailGet: JmapMethodHandler = async (ctx, args) => {
	const ids = args.ids as string[] | null | undefined;
	if (!ids)
		throw new JmapError(
			"requestTooLarge",
			"Email/get needs an explicit list of ids",
		);
	if (ids.length > LIMITS.maxObjectsInGet)
		throw new JmapError("requestTooLarge");
	const properties = args.properties as string[] | null | undefined;
	const fetchBodies = !!(
		args.fetchTextBodyValues ||
		args.fetchHTMLBodyValues ||
		args.fetchAllBodyValues
	);
	const maxBodyValueBytes = Number(args.maxBodyValueBytes ?? 0);

	const rows = await loadMessages(ctx, ids);
	const attachments = await loadAttachmentsByMessage(
		ctx,
		rows.map((row) => row.id),
	);
	const labels = await getMessageLabels(
		ctx.db,
		rows.map((row) => row.id),
	);
	const found = new Set<string>();
	const list = rows.map((row) => {
		found.add(row.id);
		const full = buildEmailObject(row, attachments.get(row.id) ?? [], {
			fetchBodies,
			maxBodyValueBytes,
			labelIds: labels
				.filter((label) => label.messageId === row.id)
				.map((label) => label.id),
		});
		if (!properties) return full;
		const picked: Record<string, unknown> = { id: row.id };
		for (const key of properties) {
			if (key.startsWith("header:"))
				picked[key] = resolveHeaderProperty(row, key);
			else if (key in full)
				picked[key] = (full as Record<string, unknown>)[key];
		}
		return picked;
	});
	return {
		accountId: ctx.accountId,
		state: await getEmailState(ctx),
		list,
		notFound: ids.filter((id) => !found.has(id)),
	};
};

export const emailQuery: JmapMethodHandler = async (ctx, args) => {
	const { ids: accessibleIds, condition } = await scope(ctx);
	const filter = filterToSql(
		args.filter as Filter | null | undefined,
		new Set(accessibleIds),
	);
	const where = filter ? and(condition, filter) : condition;
	const order = [...sortToSql(args.sort as Comparator[] | null | undefined), desc(messages.id)];
	const collapse = !!args.collapseThreads;
	const { anchor, anchorOffset, limit, position: requested } = queryPage(args, LIMITS.maxQueryLimit);
	const threadKey = sql<string>`coalesce(${messages.threadId}, ${messages.id})`;
	const totals = ctx.db.select({
		total: collapse ? sql<number>`count(distinct ${threadKey})` : count(),
	}).from(messages).where(where);
	// The relative-page query needs an anchor, offset and limit in addition to scope.
	if (totals.toSQL().params.length > 97) throw invalidArguments("Too many filter values");
	const sort = sql.join(order, sql`, `);
	const ranked = ctx.db.select({
		id: messages.id,
		ordinal: sql<number>`row_number() over (order by ${sort})`.as("ordinal"),
		member: sql<number>`row_number() over (partition by ${threadKey} order by ${sort})`.as("member"),
	}).from(messages).where(where).as("ranked");
	let position = requested;
	let total: number | undefined;
	let ids: string[];
	if (anchor != null || requested < 0) {
		// Rank once, after collapsing, so an arrival cannot move the anchor or end
		// of the list between resolving the position and reading the page. The
		// left join retains metadata even for limit 0 and offsets past the end.
		const numbered = collapse
			? sql`select id, row_number() over (order by ordinal) - 1 as idx from ${ranked} where member = 1`
			: sql`select ${messages.id}, row_number() over (order by ${sort}) - 1 as idx from ${messages} where ${where}`;
		const start = anchor != null
			? sql`max(0, (select idx from numbered where id = ${anchor}) + ${anchorOffset})`
			: sql`max(0, size + ${requested})`;
		const size = args.calculateTotal || requested < 0 ? sql`(select count(*) from numbered)` : sql`null`;
		const rows = await ctx.db.all<{ id: string | null; start: number | null; size: number | null }>(sql`
			with numbered as materialized (${numbered}),
			bounds as materialized (select ${start} as start, size from (select ${size} as size))
			select id, start, size from bounds
			left join numbered on idx >= start and idx < start + ${limit}
			order by idx`);
		if (rows[0].start === null) return { type: "anchorNotFound" };
		position = rows[0].start;
		total = rows[0].size ?? undefined;
		ids = rows.flatMap(row => row.id === null ? [] : [row.id]);
	} else {
		// Ordinary pages avoid ranking altogether unless thread collapse requires it.
		const page = collapse
			? ctx.db.select({ id: ranked.id }).from(ranked).where(sql`${ranked.member} = 1`).orderBy(asc(ranked.ordinal)).limit(limit).offset(position)
			: ctx.db.select({ id: messages.id }).from(messages).where(where).orderBy(...order).limit(limit).offset(position);
		if (args.calculateTotal) {
			const [[summary], rows] = await ctx.db.batch([totals, page]);
			total = summary.total;
			ids = rows.map(row => row.id);
		} else {
			ids = (await page).map(row => row.id);
		}
	}

	return {
		accountId: ctx.accountId,
		queryState: await getEmailState(ctx),
		canCalculateChanges: false,
		position,
		ids,
		...(args.limit !== limit ? { limit } : {}),
		...(args.calculateTotal ? { total } : {}),
	};
};

export const emailChanges: JmapMethodHandler = async () => {
	return {
		type: "cannotCalculateChanges",
		description: "Email change history is not kept; run Email/query again.",
	};
};

export const emailQueryChanges: JmapMethodHandler = async () => {
	return { type: "cannotCalculateChanges" };
};

/** Where a patched `mailboxIds` puts the message: exactly one JMAP mailbox is supported. */
function targetFromMailboxIds(
	row: MessageRow,
	patch: Record<string, unknown>,
	accessible: Set<string>,
	labelIds: string[],
):
	| {
			status?: string;
			folderId?: string | null;
			labelIds?: string[];
			category?: "primary" | "promotions" | "social" | "invoices" | "orders";
	  }
	| { error: Record<string, unknown> }
	| null {
	let ids: string[] | null = null;
	if (patch.mailboxIds && typeof patch.mailboxIds === "object") {
		ids = Object.entries(patch.mailboxIds as Record<string, boolean>)
			.filter(([, on]) => on)
			.map(([id]) => id);
	} else {
		const current = new Set(
			Object.keys(
				buildEmailObject(row, [], {
					fetchBodies: false,
					maxBodyValueBytes: 0,
					labelIds,
				}).mailboxIds,
			),
		);
		let touched = false;
		for (const [key, value] of Object.entries(patch)) {
			if (!key.startsWith("mailboxIds/")) continue;
			touched = true;
			const id = key.slice("mailboxIds/".length);
			if (value) current.add(id);
			else current.delete(id);
		}
		if (touched) ids = Array.from(current);
	}
	if (!ids) return null;
	const refs = ids.map(decodeMailboxRef);
	const invalid = {
		error: {
			type: "invalidProperties",
			properties: ["mailboxIds"],
			description:
				"Choose labels and at most one category/system mailbox within the same account",
		},
	};
	if (
		!refs.length ||
		refs.some(
			(ref) =>
				!ref ||
				!accessible.has(ref.mailboxId) ||
				ref.mailboxId !== row.mailboxId ||
				ref.kind === "account",
		)
	)
		return invalid;
	const destinations = refs.filter((ref) => ref && ref.kind !== "folder");
	const archivedTransaction = destinations.length === 2 && destinations.some(ref => ref?.kind === "role" && ref.role === "archive") && destinations.some(ref => ref?.kind === "category" && (ref.category === "invoices" || ref.category === "orders"));
	const categorizedInbox = destinations.length === 2 && destinations.some(ref => ref?.kind === "role" && ref.role === "inbox") && destinations.some(ref => ref?.kind === "category" && ["invoices", "orders", "social"].includes(ref.category));
	if (destinations.length > 1 && !archivedTransaction && !categorizedInbox) return invalid;
	const labels = [...new Set(refs.flatMap((ref) =>
		ref?.kind === "folder" ? [ref.folderId] : [],
	))];
	// Each label is checked against this message's mailbox in one statement; stay inside D1's 100 parameters.
	if (labels.length > 50) return invalid;
	const destination = archivedTransaction || categorizedInbox ? destinations.find(ref => ref?.kind === "category") : destinations[0];
	if (destination?.kind === "category")
		return {
			status: archivedTransaction ? "archived" : "received",
			folderId: null,
			labelIds: labels,
			category: destination.category,
		};
	if (destination?.kind === "role") {
		if (destination.role === "sent" && row.direction === "inbound")
			return invalid;
		return {
			status: roleToStatus(destination.role),
			folderId: null,
			labelIds: labels,
			...(destination.role === "inbox" ? { category: "primary" as const } : {}),
		};
	}
	return {
		status:
			row.direction === "outbound" && row.status !== "draft"
				? "sent"
				: "archived",
		folderId: null,
		labelIds: labels,
	};
}

function keywordsFromPatch(patch: Record<string, unknown>): {
	read?: boolean;
	starred?: boolean;
} {
	const result: { read?: boolean; starred?: boolean } = {};
	const apply = (keyword: string, value: unknown) => {
		if (keyword === KEYWORD_SEEN) result.read = !!value;
		if (keyword === KEYWORD_FLAGGED) result.starred = !!value;
	};
	if (patch.keywords && typeof patch.keywords === "object") {
		const map = patch.keywords as Record<string, boolean>;
		result.read = !!map[KEYWORD_SEEN];
		result.starred = !!map[KEYWORD_FLAGGED];
	}
	for (const [key, value] of Object.entries(patch)) {
		if (key.startsWith("keywords/"))
			apply(key.slice("keywords/".length), value);
	}
	return result;
}

/** Drafts are the only thing a client creates; everything else is a flag or a move. */
async function createDraft(
	ctx: JmapContext,
	value: Record<string, unknown>,
	accessible: Set<string>,
) {
	const target = resolveDraftsMailbox(value.mailboxIds, accessible);
	if ("error" in target) return target;
	const from = (value.from as EmailAddressObject[] | undefined)?.[0]?.email;
	if (!from)
		return { error: { type: "invalidProperties", properties: ["from"] } };
	let sender: { fromAddr: string; mailboxId: string };
	try {
		sender = await getAuthorizedSenderAddress(ctx.env, {
			userId: ctx.auth.userId,
			from,
			mailboxId: target.mailboxId,
		});
	} catch (error) {
		return {
			error: {
				type: "forbidden",
				description:
					error instanceof Error
						? error.message
						: "Cannot send from that address",
			},
		};
	}
	const addressList = (list: unknown) =>
		Array.isArray(list)
			? joinEmailAddressList(
					(list as EmailAddressObject[]).map((item) =>
						item.name
							? `"${item.name.replace(/"/g, '\\"')}" <${item.email}>`
							: item.email,
					),
				)
			: "";
	const bodyValues = (value.bodyValues ?? {}) as Record<
		string,
		{ value: string }
	>;
	const partText = (parts: unknown) =>
		Array.isArray(parts) && parts[0]?.partId
			? (bodyValues[parts[0].partId]?.value ?? "")
			: "";
	const text = partText(value.textBody);
	const html = partText(value.htmlBody);
	const references = Array.isArray(value.references)
		? (value.references as string[]).join(" ")
		: null;

	const id = await insertDraft(ctx, {
		mailboxId: sender.mailboxId,
		fromAddr: sender.fromAddr,
		toAddr: addressList(value.to),
		ccAddr: addressList(value.cc) || null,
		bccAddr: addressList(value.bcc) || null,
		subject: typeof value.subject === "string" ? value.subject : null,
		textBody: text || null,
		htmlBody: html || null,
		inReplyTo: Array.isArray(value.inReplyTo)
			? ((value.inReplyTo as string[])[0] ?? null)
			: null,
		references,
	});

	const uploads: AttachmentContent[] = [];
	for (const part of (value.attachments as
		| Array<{
				blobId?: string;
				name?: string;
				type?: string;
				disposition?: string;
				cid?: string;
		  }>
		| undefined) ?? []) {
		const blob = part.blobId ? decodeBlobId(part.blobId) : null;
		if (!blob || blob.kind !== "up") continue;
		const upload = await readUpload(ctx, blob.id);
		if (!upload) continue;
		uploads.push({
			filename: part.name ?? upload.name ?? "attachment",
			type: part.type ?? upload.type,
			content: upload.content,
			disposition:
				part.disposition === "inline"
					? ("inline" as const)
					: ("attachment" as const),
			contentId: part.cid ?? null,
		});
	}
	if (uploads.length) {
		try {
			await storeMessageAttachments(ctx.env, id, uploads);
		} catch (error) {
			await ctx.db.delete(messages).where(eq(messages.id, id));
			return {
				error: {
					type: "tooLarge",
					description:
						error instanceof Error ? error.message : "Attachments rejected",
				},
			};
		}
	}
	return { id };
}

export const emailSet: JmapMethodHandler = async (ctx, args) => {
	const oldState = await getEmailState(ctx);
	if (args.ifInState && args.ifInState !== oldState)
		return { type: "stateMismatch" };
	const accessible = await listAccessibleMailboxIdSet(ctx);
	const mailboxRows = await listJmapMailboxes(ctx);
	const writable = new Set(
		mailboxRows
			.filter((row) => row.permission !== "read_only")
			.map((row) => row.id),
	);
	// Moving or deleting mail needs full_access, as in the REST routes (canManage);
	// send_on_behalf keeps flags and its own drafts.
	const manageable = new Set(
		mailboxRows
			.filter((row) => row.permission === "full_access")
			.map((row) => row.id),
	);
	const created: Record<string, unknown> = {};
	const notCreated: Record<string, unknown> = {};
	const updated: Record<string, null> = {};
	const notUpdated: Record<string, unknown> = {};
	const destroyed: string[] = [];
	const notDestroyed: Record<string, unknown> = {};

	for (const [creationId, value] of Object.entries(
		(args.create ?? {}) as Record<string, Record<string, unknown>>,
	)) {
		const result = await createDraft(ctx, value, writable);
		if ("error" in result) {
			notCreated[creationId] = result.error;
			continue;
		}
		ctx.createdIds[creationId] = result.id;
		const [row] = await loadMessages(ctx, [result.id]);
		created[creationId] = row
			? buildEmailObject(row, [], { fetchBodies: false, maxBodyValueBytes: 0 })
			: { id: result.id };
	}

	const updates = Object.entries(
		(args.update ?? {}) as Record<string, Record<string, unknown>>,
	);
	const rows = await loadMessages(
		ctx,
		updates.map(([id]) => id),
	);
	const byId = new Map(rows.map((row) => [row.id, row]));
	const updateLabels = await getMessageLabels(
		ctx.db,
		rows.map((row) => row.id),
	);
	for (const [id, patch] of updates) {
		const row = byId.get(id);
		if (!row || !row.mailboxId) {
			notUpdated[id] = { type: "notFound" };
			continue;
		}
		if (!writable.has(row.mailboxId)) {
			notUpdated[id] = { type: "forbidden" };
			continue;
		}
		const currentLabelIds = updateLabels
			.filter((label) => label.messageId === row.id)
			.map((label) => label.id);
		const move = targetFromMailboxIds(row, patch, accessible, currentLabelIds);
		if (move && "error" in move) {
			notUpdated[id] = move.error;
			continue;
		}
		// A patch that restates where the message already is only changes flags.
		const moves = !!move && (
			(move.status !== undefined && move.status !== row.status) ||
			(move.folderId !== undefined && move.folderId !== row.folderId) ||
			(move.category !== undefined && move.category !== row.category) ||
			(move.labelIds !== undefined && (move.labelIds.length !== currentLabelIds.length || move.labelIds.some((labelId) => !currentLabelIds.includes(labelId))))
		);
		if (moves && !manageable.has(row.mailboxId)) {
			notUpdated[id] = { type: "forbidden", description: "Moving mail needs full access to the mailbox" };
			continue;
		}
		const flags = keywordsFromPatch(patch);
		const set: Partial<MessageRow> = {};
		let savedWithLabels=false;
		if (flags.read !== undefined) set.read = flags.read;
		if (flags.starred !== undefined) set.starred = flags.starred;
		if (move) {
			if (move.status !== undefined) set.status = move.status;
			if (move.folderId !== undefined) set.folderId = move.folderId;
			if (move.category) set.category = move.category;
			if (move.labelIds) {
				if (
					(await validLabelIds(ctx.db, row.mailboxId, move.labelIds)).length !==
					move.labelIds.length
				) {
					notUpdated[id] = {
						type: "invalidProperties",
						properties: ["mailboxIds"],
					};
					continue;
				}
				const changes = [
					ctx.env.DB.prepare(
						"DELETE FROM message_labels WHERE message_id=?",
					).bind(id),
					...move.labelIds.map((folderId) =>
						ctx.env.DB.prepare(
							"INSERT INTO message_labels(message_id,folder_id) VALUES(?,?)",
						).bind(id, folderId),
					),
				];
				const oldLabels=updateLabels.filter(label=>label.messageId===id);
				if (Object.keys(set).length) {
					const query=ctx.db.update(messages).set(set).where(eq(messages.id,id)).toSQL();
					changes.push(ctx.env.DB.prepare(query.sql).bind(...query.params));
					savedWithLabels=true;
				}
				changes.push(...paperlessOutbox(ctx.env,row.mailboxId,id,ctx.auth.user.id,move.labelIds.filter(labelId=>labelId!==row.folderId&&!oldLabels.some(label=>label.id===labelId))));
				await ctx.env.DB.batch(changes);
				await enqueuePaperlessMessage(ctx.env,row.mailboxId,id);
			}
		}
		if (Object.keys(set).length && !savedWithLabels)
			await ctx.db.update(messages).set(set).where(eq(messages.id, id));
		updated[id] = null;
	}

	// JMAP destroy is permanent; Mailflare keeps a trash, so destroy moves there
	// and a second destroy from Trash deletes the row.
	const destroyIds = (args.destroy ?? []) as string[];
	const destroyRows = await loadMessages(ctx, destroyIds);
	const destroyById = new Map(destroyRows.map((row) => [row.id, row]));
	for (const id of destroyIds) {
		const row = destroyById.get(id);
		if (!row || !row.mailboxId) {
			notDestroyed[id] = { type: "notFound" };
			continue;
		}
		// A delegate may delete their own draft; anything else needs full_access.
		const ownDraft = row.status === "draft" && row.userId === ctx.auth.userId;
		if (!writable.has(row.mailboxId) || !(manageable.has(row.mailboxId) || ownDraft)) {
			notDestroyed[id] = { type: "forbidden" };
			continue;
		}
		if (row.status === "trash" || row.status === "draft")
			await deleteMessageWithObjects(ctx.env, ctx.db, row.id, row.rawR2Key);
		else
			await ctx.db
				.update(messages)
				.set({ status: "trash", folderId: null })
				.where(eq(messages.id, id));
		destroyed.push(id);
	}

	return {
		accountId: ctx.accountId,
		oldState,
		newState: await getEmailState(ctx),
		created,
		updated,
		destroyed,
		notCreated,
		notUpdated,
		notDestroyed,
	};
};

/**
 * Import one uploaded `message/rfc822` blob as a draft (RFC 8621 §4.8). Clients
 * that compose MIME locally send by uploading it, importing it into Drafts and
 * then submitting it, so this is the first half of their send path. The raw
 * bytes are kept verbatim under `drafts/` and the parsed headers fill the
 * columns the rest of Mailflare reads, including `providerMessageId`, which is
 * what lets a client find its own draft again with a Message-ID header filter.
 */
async function importEmail(
	ctx: JmapContext,
	value: Record<string, unknown>,
	writable: Set<string>,
): Promise<{ id: string } | { error: JmapSetError }> {
	const target = resolveDraftsMailbox(value.mailboxIds, writable);
	if ("error" in target) return target;

	const blob =
		typeof value.blobId === "string" ? decodeBlobId(value.blobId) : null;
	if (!blob || blob.kind !== "up")
		return {
			error: {
				type: "blobNotFound",
				description: "blobId must name an upload from this account",
			},
		};
	const upload = await readUpload(ctx, blob.id);
	if (!upload)
		return { error: { type: "blobNotFound", description: "No such upload" } };
	if (upload.content.byteLength === 0)
		return {
			error: { type: "invalidEmail", description: "The blob is empty" },
		};
	if (upload.content.byteLength > LIMITS.maxSizeUpload)
		return {
			error: {
				type: "tooLarge",
				description: "The message exceeds maxSizeUpload",
			},
		};

	let parsed: Awaited<ReturnType<typeof parseRawMime>>;
	try {
		parsed = await parseRawMime(upload.content);
	} catch (error) {
		return {
			error: {
				type: "invalidEmail",
				description:
					error instanceof Error
						? error.message
						: "The blob is not a MIME message",
			},
		};
	}
	if (!parsed.fromAddr)
		return {
			error: {
				type: "invalidEmail",
				description: "The message has no From header",
			},
		};

	let sender: { fromAddr: string; mailboxId: string };
	try {
		sender = await getAuthorizedSenderAddress(ctx.env, {
			userId: ctx.auth.userId,
			from: parsed.fromAddr,
			mailboxId: target.mailboxId,
		});
	} catch (error) {
		return {
			error: {
				type: "forbidden",
				description:
					error instanceof Error
						? error.message
						: "Cannot send from that address",
			},
		};
	}

	const flags = importFlags(value.keywords);
	const id = await insertDraft(ctx, {
		mailboxId: sender.mailboxId,
		fromAddr: sender.fromAddr,
		toAddr: parsed.toAddr ?? "",
		ccAddr: parsed.ccAddr,
		replyTo: parsed.replyTo,
		headerMetadata: parsed.headerMetadata,
		bccAddr: parsed.bccAddr,
		subject: parsed.subject,
		textBody: parsed.text,
		htmlBody: parsed.html,
		inReplyTo: parsed.inReplyTo,
		references: parsed.references.length ? parsed.references.join(" ") : null,
		read: flags.read,
		starred: flags.starred,
		// Angle brackets are kept, as inbound rows store them.
		providerMessageId: parsed.messageId,
		threadId: await resolveThreadId(ctx.db, {
			mailboxId: sender.mailboxId,
			messageId: parsed.messageId,
			inReplyTo: parsed.inReplyTo,
			references: parsed.references,
		}),
		createdAt: parseReceivedAt(value.receivedAt) ?? parsed.date ?? new Date(),
	});

	// Nothing may be left half-imported, so the row and the bytes go together.
	let rawR2Key: string | null = null;
	try {
		rawR2Key = await storeRawDraftMime(ctx, id, upload.content);
		await ctx.db.update(messages).set({ rawR2Key }).where(eq(messages.id, id));
		if (parsed.attachments.length)
			await storeMessageAttachments(ctx.env, id, parsed.attachments);
	} catch (error) {
		try {
			await deleteMessageWithObjects(ctx.env, ctx.db, id, rawR2Key);
		} catch (cleanupError) {
			console.error(
				`Failed to clean up rejected Email/import draft ${id}`,
				cleanupError,
			);
		}
		return {
			error: {
				type: "tooLarge",
				description:
					error instanceof Error ? error.message : "Attachments rejected",
			},
		};
	}
	// The bytes belong to the message now, so release the upload.
	try {
		await deleteUpload(ctx, blob.id);
	} catch (error) {
		// The import is already complete. Failing it here would make a client retry
		// and create a duplicate draft merely because temporary cleanup failed.
		console.warn(`Failed to delete claimed JMAP upload ${blob.id}`, error);
	}
	return { id };
}

export const emailImport: JmapMethodHandler = async (ctx, args) => {
	const oldState = await getEmailState(ctx);
	if (args.ifInState && args.ifInState !== oldState)
		return { type: "stateMismatch" };
	const emails = (args.emails ?? {}) as Record<string, Record<string, unknown>>;
	if (Object.keys(emails).length > LIMITS.maxObjectsInSet)
		throw new JmapError("requestTooLarge");
	const writable = new Set(
		(await listJmapMailboxes(ctx))
			.filter((row) => row.permission !== "read_only")
			.map((row) => row.id),
	);
	const created: Record<string, unknown> = {};
	const notCreated: Record<string, unknown> = {};

	for (const [creationId, value] of Object.entries(emails)) {
		const result = await importEmail(ctx, value ?? {}, writable);
		if ("error" in result) {
			notCreated[creationId] = result.error;
			continue;
		}
		ctx.createdIds[creationId] = result.id;
		const [row] = await loadMessages(ctx, [result.id]);
		if (!row) {
			notCreated[creationId] = {
				type: "serverFail",
				description: "The imported message could not be read back",
			};
			continue;
		}
		// The same values Email/get would answer, so the client can act on them straight away.
		const object = buildEmailObject(
			row,
			(await loadAttachmentsByMessage(ctx, [row.id])).get(row.id) ?? [],
			{ fetchBodies: false, maxBodyValueBytes: 0 },
		);
		created[creationId] = {
			id: object.id,
			blobId: object.blobId,
			threadId: object.threadId,
			size: object.size,
		};
	}

	return {
		accountId: ctx.accountId,
		oldState,
		newState: await getEmailState(ctx),
		created,
		notCreated,
	};
};

export const emailUnsupported =
	(method: string): JmapMethodHandler =>
	async () => ({
		type: "unknownMethod",
		description: `${method} is not supported`,
	});

/** Thread/get: every message sharing a thread key, oldest first. */
export const threadGet: JmapMethodHandler = async (ctx, args) => {
	const ids = args.ids as string[] | null | undefined;
	if (!ids)
		throw new JmapError(
			"requestTooLarge",
			"Thread/get needs an explicit list of ids",
		);
	const threadKey = sql<string>`coalesce(${messages.threadId}, ${messages.id})`;
 const rows: { id: string; thread: string; createdAt: Date }[] = [];
 for (const batch of await scopedIdBatches(ctx, ids)) {
  rows.push(...await ctx.db.select({ id: messages.id, thread: threadKey, createdAt: messages.createdAt }).from(messages)
   .where(and(batch.condition, inArray(threadKey, batch.ids))).orderBy(asc(messages.createdAt)));
 }
 rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
	const grouped = new Map<string, string[]>();
	for (const row of rows)
		grouped.set(row.thread, [...(grouped.get(row.thread) ?? []), row.id]);
	return {
		accountId: ctx.accountId,
		state: await getEmailState(ctx),
		list: Array.from(grouped, ([id, emailIds]) => ({ id, emailIds })),
		notFound: ids.filter((id) => !grouped.has(id)),
	};
};

export const threadChanges: JmapMethodHandler = async () => ({
	type: "cannotCalculateChanges",
});

/** SearchSnippet/get: the subject and a body excerpt around the first match, with <mark> tags. */
export const searchSnippetGet: JmapMethodHandler = async (ctx, args) => {
	const ids = (args.emailIds as string[]) ?? [];
	const filter = (args.filter ?? {}) as {
		text?: string;
		subject?: string;
		body?: string;
	};
	const term = (filter.text ?? filter.body ?? filter.subject ?? "").trim();
	const rows = await loadMessages(ctx, ids);
	const found = new Set<string>();
	const escape = (value: string) =>
		value.replace(
			/[&<>]/g,
			(char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!,
		);
	const highlight = (value: string | null) => {
		if (!value) return null;
		if (!term) return escape(value);
		const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig");
		return escape(value).replace(re, (match) => `<mark>${match}</mark>`);
	};
	const list = rows.map((row) => {
		found.add(row.id);
		const body = row.textBody ?? row.snippet ?? "";
		let excerpt: string | null = null;
		if (term) {
			const index = body.toLowerCase().indexOf(term.toLowerCase());
			if (index >= 0)
				excerpt = highlight(body.slice(Math.max(index - 80, 0), index + 160));
		}
		return {
			emailId: row.id,
			subject: highlight(row.subject),
			preview: excerpt,
		};
	});
	return {
		accountId: ctx.accountId,
		list,
		notFound: ids.filter((id) => !found.has(id)),
	};
};

export { count, desc, mailboxRefCondition, invalidArguments };
