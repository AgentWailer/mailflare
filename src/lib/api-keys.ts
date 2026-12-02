import bcrypt from "bcryptjs";
import { newId } from "@/lib/ids";

const KEY_PREFIX = "ep_";
/** Keys are `ep_` plus a 21-character id; anything far longer is not one. */
export const MAX_API_KEY_LENGTH = 256;
const encoder = new TextEncoder();

export type IssuedApiKey = {
	fullKey: string;
	prefix: string;
	/** bcrypt, stored in `key_hash` so an older release can still verify the key. */
	hash: string;
	/** SHA-256 hex, stored in `key_sha256`; requests are verified with it. */
	sha256: string;
};

/** Lowercase hex SHA-256 of an API key. */
export async function hashApiKey(fullKey: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(fullKey));
	let hex = "";
	for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
	return hex;
}

/** Constant-time comparison of two hashes; different lengths never match. */
export function timingSafeEqualText(left: string, right: string): boolean {
	const a = encoder.encode(left);
	const b = encoder.encode(right);
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let index = 0; index < a.length; index += 1) diff |= a[index]! ^ b[index]!;
	return diff === 0;
}

/**
 * A new key. Keys are random and long, so SHA-256 is enough to verify them and
 * costs microseconds per request where bcrypt costs tens of milliseconds. The
 * bcrypt hash is still written once, at creation, so that rolling the release
 * back does not lock out keys made after the update.
 */
export async function generateApiKey(): Promise<IssuedApiKey> {
	const fullKey = `${KEY_PREFIX}${newId()}`;
	return { fullKey, prefix: apiKeyLookupPrefix(fullKey), hash: bcrypt.hashSync(fullKey, 10), sha256: await hashApiKey(fullKey) };
}

/** The part of a key stored in the clear and used to find keys issued before SHA-256. */
export function apiKeyLookupPrefix(key: string): string {
	return key.slice(0, 12);
}

/** bcrypt check for keys that have no SHA-256 yet. Anything that is not a bcrypt hash fails without running bcrypt. */
export function verifyApiKey(fullKey: string, hash: string): boolean {
	if (!hash.startsWith("$2")) return false;
	return bcrypt.compareSync(fullKey, hash);
}

export function parseScopes(scopesJson: string): string[] {
	try {
		const parsed = JSON.parse(scopesJson) as unknown;
		return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : [];
	} catch {
		return [];
	}
}

export function scopesToJson(scopes: string[]): string {
	return JSON.stringify(scopes);
}
