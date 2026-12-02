import { and, eq, isNull, type SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { apiKeys } from "@/db/schema";
import { apiKeyLookupPrefix, hashApiKey, MAX_API_KEY_LENGTH, timingSafeEqualText, verifyApiKey } from "@/lib/api-keys";

type ApiKeyRecord = typeof apiKeys.$inferSelect;
type ApiKeyKind = ApiKeyRecord["kind"];

function ofKind(match: SQL | undefined, kind: ApiKeyKind | undefined): SQL | undefined {
	return kind ? and(match, eq(apiKeys.kind, kind)) : match;
}

/**
 * The key row for a presented API key, or null.
 *
 * A key is found by its SHA-256 and compared in constant time. A key issued
 * before SHA-256 has only its bcrypt hash: it is found by its prefix and checked
 * with bcrypt once, and a match stores its SHA-256 on the row, so every later
 * request takes the cheap path and the owner does not have to issue it again.
 * The bcrypt hash stays, which keeps the key working after a rollback.
 */
export async function findApiKeyForSecret(db: AppDatabase, secret: string, options: { kind?: ApiKeyKind } = {}): Promise<ApiKeyRecord | null> {
	const presented = secret.trim();
	if (!presented || presented.length > MAX_API_KEY_LENGTH) return null;
	const digest = await hashApiKey(presented);

	const [hashed] = await db.select().from(apiKeys).where(ofKind(eq(apiKeys.keySha256, digest), options.kind)).limit(1);
	if (hashed?.keySha256 && timingSafeEqualText(hashed.keySha256, digest)) return hashed;

	const legacy = await db
		.select()
		.from(apiKeys)
		.where(ofKind(and(eq(apiKeys.prefix, apiKeyLookupPrefix(presented)), isNull(apiKeys.keySha256)), options.kind));
	for (const candidate of legacy) {
		if (!verifyApiKey(presented, candidate.keyHash)) continue;
		await db.update(apiKeys).set({ keySha256: digest }).where(and(eq(apiKeys.id, candidate.id), isNull(apiKeys.keySha256)));
		return { ...candidate, keySha256: digest };
	}
	return null;
}
