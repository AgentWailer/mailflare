import { sql, type SQLWrapper } from "drizzle-orm";

function unsigned(value: unknown, fallback: number) {
	if (value == null) return fallback;
	if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function parsePagination(input: URLSearchParams | { limit?: number; offset?: number }, defaultLimit = 50, maxLimit = 100) {
	const limit = unsigned(input instanceof URLSearchParams ? input.get("limit") : input.limit, defaultLimit);
	const offset = unsigned(input instanceof URLSearchParams ? input.get("offset") : input.offset, 0);
	if (!limit || offset === null) return null;
	return { limit: Math.min(limit, maxLimit), offset };
}

export type MessageCursor = { createdAt: number; id: string };

export function encodeMessageCursor(row: { createdAt: Date; id: string }) {
	return Buffer.from(JSON.stringify([Math.floor(row.createdAt.getTime() / 1000), row.id])).toString("base64url");
}

export function decodeMessageCursor(value: string): MessageCursor | null {
	if (value.length > 1024 || !/^[\w-]+$/.test(value)) return null;
	try {
		const pair = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
		if (!Array.isArray(pair) || pair.length !== 2) return null;
		const [createdAt, id] = pair;
		if (!Number.isSafeInteger(createdAt) || typeof id !== "string" || !id || id.length > 200) return null;
		return { createdAt, id };
	} catch {
		return null;
	}
}

/** Compare after grouping so older members of an earlier conversation never resurface. */
export function beforeCursor(cursor: MessageCursor | undefined, createdAt: SQLWrapper, id: SQLWrapper) {
	return cursor && sql`(${createdAt}, ${id}) < (${cursor.createdAt}, ${cursor.id})`;
}
