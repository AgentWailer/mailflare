import { listRequestError } from "./list-failure";
import { getMessageFolderParams } from "@/lib/messages/folder-params";
import { authFetch, getClientSessionToken } from "@/lib/auth/client";
import { parseSearchQuery } from "@/lib/search/query-utils";
import { getUserTimeZone } from "@/lib/time/utils";
import { setCachedMessageRead } from "@/lib/messages/detail-cache";
import type { MessageFilterOptions, MessageFolder } from "./types";
import type { MessageCounts, MessageListResponse } from "./types";

/**
 * The search string goes to the server whole; operators are parsed there
 * against the full-text index. Only the read state is lifted out here so the
 * unread toggle and `is:unread` share one `read` parameter.
 */
export function parseMessageSearchQuery(query: string): MessageFilterOptions {
	const parsed = parseSearchQuery(query);
	const filters: MessageFilterOptions = {};
	if (parsed.read) filters.read = parsed.read;
	const remaining = query.replace(/(^|\s)(is:(un)?read|:(un)?read)(?=\s|$)/gi, " ").replace(/\s+/g, " ").trim();
	if (remaining) filters.query = remaining;
	return filters;
}

export function getMessageQueryParams(
	folder: MessageFolder,
	mailboxId?: string | null,
	filters?: MessageFilterOptions,
	folderId?: string | null,
) {
	// Header searches span folders, labels and both mail directions. Keep mailbox
	// access scoped, but never carry the currently open folder into a search.
	const searching = !!(filters?.query?.trim() || filters?.title?.trim());
	const params = searching ? new URLSearchParams(mailboxId ? { mailboxId } : {}) : getMessageFolderParams(folder, mailboxId, folderId);
	params.set("timeZone", getUserTimeZone());
	const searchFilters = filters?.query ? parseMessageSearchQuery(filters.query) : null;
	const parsedFilters = searchFilters
		? { ...filters, ...searchFilters, read: filters?.read ?? searchFilters.read }
		: filters;
	if (parsedFilters?.query?.trim()) params.set("q", parsedFilters.query.trim());
	if (parsedFilters?.title?.trim()) params.set("title", parsedFilters.title.trim());
	if (parsedFilters?.read && parsedFilters.read !== "all") params.set("read", parsedFilters.read);
	if (filters?.limit) params.set("limit", String(filters.limit));
	if (filters?.offset) params.set("offset", String(filters.offset));
	if (filters?.group) params.set("group", filters.group);

	return params;
}

const messageCountsCache = new Map<string, MessageCounts>();
/** `started` is false while the request still waits out its gap and can take in later changes. */
const messageCountsRequests = new Map<string, { promise: Promise<MessageCounts | undefined>; generation: number; started: boolean }>();
/** When the last counts request of a key ended and how long it took, for the gap before the next. */
const messageCountsTiming = new Map<string, { finishedAt: number; durationMs: number }>();
// Enough for the system folders and recent searches/pages, even on a long-lived tab.
const MAX_LIST_PAGES = 32;
const PREFETCH_TTL_MS = 120_000;
const messageListCache = new Map<string, MessageListResponse>();
const prefetchedMessageListAt = new Map<string, number>();
const messageListRequests = new Map<string, { promise: Promise<MessageListResponse>; generation: number }>();
let messageCacheGeneration = 0;
let messageCountsGeneration = 0;
let messageClientGeneration = 0;
let messageClientToken: string | null = null;

/** Leave eight slots for visible pages. A long label tree must not evict the inbox
 * or endlessly replace useful entries with other speculative pages. */
export function canPreloadMessageList() {
	ensureMessageClientSession();
	const now = Date.now();
	for (const [key, at] of prefetchedMessageListAt) {
		if (now - at < PREFETCH_TTL_MS) continue;
		prefetchedMessageListAt.delete(key);
		messageListCache.delete(key);
	}
	return messageListCache.size < MAX_LIST_PAGES - 8;
}

export function clearMessageCountsCache() {
	messageCountsGeneration += 1;
	messageCountsCache.clear();
	// Keep in-flight requests: multiple refresh listeners must not start overlapping
	// archive-wide aggregates. A changed generation schedules one fresh follow-up.
}

export function clearMessageListCache() {
	messageCacheGeneration += 1;
	messageListCache.clear();
	prefetchedMessageListAt.clear();
	// Retain pending requests so multiple listeners schedule only one fresh follow-up.
}

/**
 * Mirror a read/unread change into the cached lists and details, so a list
 * remounted later (or a detail reopened) never shows the old state.
 */
export function markMessagesReadInCaches(messageIds: string[], read: boolean) {
	const ids = new Set(messageIds);
	for (const [key, response] of messageListCache) {
		if (!response.messages?.some((message) => ids.has(message.id))) continue;
		messageListCache.set(key, {
			...response,
			messages: response.messages.map((message) => {
				if (!ids.has(message.id)) return message;
				const threadSize = message.threadMessageIds?.length;
				return {
					...message,
					read,
					...(threadSize !== undefined ? { threadUnread: read ? 0 : threadSize } : {}),
				};
			}),
		});
	}
	for (const id of ids) setCachedMessageRead(id, read);
	// Quiet list actions still need to reconcile every unread counter with the server.
	clearMessageCountsCache();
	if (typeof window !== "undefined") window.dispatchEvent(new Event("mailflare:message-counts-changed"));
}

// Caches must drop on every change, including ones made while no list is mounted
// (e.g. reading a message from the popup on a page without the inbox list).
if (typeof window !== "undefined") {
	window.addEventListener("mailflare:messages-changed", () => {
		clearMessageListCache();
		clearMessageCountsCache();
	});
}

export function clearMessageClientState() {
	messageClientToken = getClientSessionToken();
	messageClientGeneration += 1;
	messageCacheGeneration += 1;
	messageCountsGeneration += 1;
	messageCountsCache.clear();
	messageCountsRequests.clear();
	messageCountsTiming.clear();
	messageListCache.clear();
	prefetchedMessageListAt.clear();
	messageListRequests.clear();
}

function ensureMessageClientSession() {
	if (messageClientToken !== getClientSessionToken()) clearMessageClientState();
}

export function getMessageClientGeneration() {
	ensureMessageClientSession();
	return messageClientGeneration;
}

/** Let foreground lists and counters finish before starting speculative work. */
export function hasPendingMessageRequests() {
	ensureMessageClientSession();
	return messageListRequests.size > 0 || messageCountsRequests.size > 0;
}

/** How many times its own duration a counts request leaves D1 alone before the next one starts. */
const COUNTS_GAP_FACTOR = 8;
const COUNTS_MAX_GAP_MS = 15_000;

/**
 * The pause after a counts request before the next one for the same counters. The counts read every
 * message of the mailbox (about 0.3 s on 74,000 messages, a second when D1 is busy) and D1 answers
 * one query at a time, so refreshing after every read change kept it occupied and made the list wait
 * 10 to 20 seconds. Spacing the requests by a multiple of their own duration keeps the counts at a
 * small share of D1, and a slower database is asked less often. The unread count of the inbox is
 * adjusted on the page at once (`mailflare:message-counts-delta`) and does not wait for this.
 */
export function messageCountsGapMs(lastDurationMs: number): number {
	if (!Number.isFinite(lastDurationMs) || lastDurationMs <= 0) return 0;
	return Math.min(COUNTS_MAX_GAP_MS, Math.round(lastDurationMs * COUNTS_GAP_FACTOR));
}

export async function fetchMessageCounts(mailboxId?: string | null, force = false): Promise<MessageCounts | undefined> {
	ensureMessageClientSession();
	const requestToken = getClientSessionToken();
	const key = mailboxId ?? "all";
	if (!force && messageCountsCache.has(key)) return messageCountsCache.get(key);
	const clientGeneration = messageClientGeneration;
	const pending = messageCountsRequests.get(key);
	if (pending) {
		// A request still waiting for its turn answers for every change made meanwhile.
		if (pending.generation === messageCountsGeneration || !pending.started) {
			pending.generation = messageCountsGeneration;
			return pending.promise;
		}
		return pending.promise.catch(() => undefined).then(() =>
			clientGeneration === getMessageClientGeneration() ? fetchMessageCounts(mailboxId, true) : undefined,
		);
	}

	const timing = messageCountsTiming.get(key);
	const waitMs = timing ? timing.finishedAt + messageCountsGapMs(timing.durationMs) - Date.now() : 0;
	const entry: { promise: Promise<MessageCounts | undefined>; generation: number; started: boolean } = {
		promise: Promise.resolve(undefined),
		generation: messageCountsGeneration,
		started: waitMs <= 0,
	};
	const request = (async () => {
		if (waitMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, waitMs));
			if (clientGeneration !== getMessageClientGeneration()) return undefined;
			entry.started = true;
		}
		// Taken when the request leaves, so it stands for every change made before that.
		const requestGeneration = messageCacheGeneration;
		const countsGeneration = messageCountsGeneration;
		entry.generation = countsGeneration;
		const startedAt = Date.now();
		const params = new URLSearchParams();
		if (mailboxId) params.set("mailboxId", mailboxId);
		const query = params.toString();
		let res: Response;
		try {
			res = await authFetch(`/api/messages/counts${query ? `?${query}` : ""}`, { cache: force ? "no-store" : "default", priority: "low" });
		} finally {
			if (clientGeneration === messageClientGeneration) messageCountsTiming.set(key, { finishedAt: Date.now(), durationMs: Date.now() - startedAt });
		}
		if (!res.ok) throw new Error(`Message counts request failed (${res.status})`);
		const data = (await res.json()) as { counts?: MessageCounts };
		const counts = data.counts;
		if (
			counts &&
			requestGeneration === messageCacheGeneration &&
			countsGeneration === messageCountsGeneration
			&& requestToken === getClientSessionToken()
		) {
			messageCountsCache.set(key, counts);
		}
		return counts;
	})().finally(() => {
		if (messageCountsRequests.get(key)?.promise === request) {
			messageCountsRequests.delete(key);
		}
	});

	entry.promise = request;
	messageCountsRequests.set(key, entry);
	return request;
}

// Keep cache and navigation keys offset-based. A cursor only accelerates a
// sequential request within exactly the same mailbox, filters and page size.
function listRequestQuery(params: URLSearchParams) {
	const offset = Number(params.get("offset"));
	const limit = Number(params.get("limit"));
	if (!limit || offset < limit || params.has("cursor")) return params.toString();
	const previous = new URLSearchParams(params);
	if (offset === limit) previous.delete("offset");
	else previous.set("offset", String(offset - limit));
	const cursor = getCachedMessageList(previous)?.nextCursor;
	if (!cursor) return params.toString();
	const query = new URLSearchParams(params);
	query.set("cursor", cursor);
	return query.toString();
}

export async function fetchMessageList(params: URLSearchParams, force = false, background = false): Promise<MessageListResponse> {
	ensureMessageClientSession();
	const requestToken = getClientSessionToken();
	const key = params.toString();
	const cached = getCachedMessageList(params);
	if (!force && cached) return cached;
	const pending = messageListRequests.get(key);
	if (pending) {
		if (pending.generation === messageCacheGeneration) return pending.promise;
		const clientGeneration = messageClientGeneration;
		return pending.promise.catch(() => ({})).then((response) =>
			clientGeneration === messageClientGeneration ? fetchMessageList(params, true) : response,
		);
	}

	const requestGeneration = messageCacheGeneration;
	const request = authFetch(`/api/messages?${force ? key : listRequestQuery(params)}`, {
		cache: force ? "no-store" : "default",
		early: !force && !background,
		// An ended sign-in is said in the list's own notice ("reload the page"). Leaving for the login page
		// from a background read would throw away a message being written.
		redirectOnUnauthorized: false,
		...(background ? { priority: "low", headers: { "X-Mailflare-Preload": "1" } } : { priority: "high" }),
	})
		.then((res) => {
			if (!res.ok) throw listRequestError(res.status);
			return res.json();
		})
		.then((data) => {
			const response = data as MessageListResponse;
			if (requestGeneration === messageCacheGeneration && requestToken === getClientSessionToken()) {
				messageListCache.delete(key);
				messageListCache.set(key, response);
				if (messageListCache.size > MAX_LIST_PAGES) {
					const oldest = messageListCache.keys().next().value!;
					messageListCache.delete(oldest);
					prefetchedMessageListAt.delete(oldest);
				}
				if (background) prefetchedMessageListAt.set(key, Date.now());
				else prefetchedMessageListAt.delete(key);
			}
			return response;
		})
		.finally(() => {
			if (messageListRequests.get(key)?.promise === request) {
				messageListRequests.delete(key);
			}
		});

	messageListRequests.set(key, { promise: request, generation: requestGeneration });
	return request;
}

export function getCachedMessageList(params: URLSearchParams): MessageListResponse | undefined {
	ensureMessageClientSession();
	const key = params.toString();
	const prefetchedAt = prefetchedMessageListAt.get(key);
	if (prefetchedAt !== undefined && Date.now() - prefetchedAt >= PREFETCH_TTL_MS) {
		messageListCache.delete(key);
		prefetchedMessageListAt.delete(key);
	}
	const response = messageListCache.get(key);
	if (response) {
		messageListCache.delete(key);
		messageListCache.set(key, response);
	}
	return response;
}
