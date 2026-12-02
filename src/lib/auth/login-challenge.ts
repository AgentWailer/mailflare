import { and, eq, gt, lt, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { loginChallenges } from "@/db/schema";
import { newId } from "@/lib/ids";
import { hashSessionToken } from "@/lib/auth/session";
import { MAX_CHALLENGE_ATTEMPTS } from "@/lib/auth/second-factor-attempts-utils";

const CHALLENGE_MINUTES = 5;

/** Issued once the password is right; the second factor completes it. */
export async function createLoginChallenge(env: CloudflareEnv, userId: string): Promise<string> {
	const db = getDb(env);
	const token = newId("mfa");
	const expiresAt = new Date(Date.now() + CHALLENGE_MINUTES * 60 * 1000);
	await db.insert(loginChallenges).values({ id: newId(), userId, tokenHash: await hashSessionToken(token), expiresAt });
	return token;
}

/**
 * Count one code against a live challenge before the code is checked, so a
 * wrong code can be retried within the window but no more than
 * `MAX_CHALLENGE_ATTEMPTS` times, however many are sent at once. Null when the
 * challenge is unknown, expired or used up.
 */
export async function claimLoginChallengeAttempt(env: CloudflareEnv, token: string): Promise<{ userId: string; attempt: number } | null> {
	const db = getDb(env);
	const [row] = await db
		.update(loginChallenges)
		.set({ failedAttempts: sql`${loginChallenges.failedAttempts} + 1` })
		.where(and(eq(loginChallenges.tokenHash, await hashSessionToken(token)), gt(loginChallenges.expiresAt, new Date()), lt(loginChallenges.failedAttempts, MAX_CHALLENGE_ATTEMPTS)))
		.returning({ userId: loginChallenges.userId, attempt: loginChallenges.failedAttempts });
	return row ?? null;
}

/** Remove a challenge; true only for the one request that removed it. */
export async function consumeLoginChallenge(env: CloudflareEnv, token: string): Promise<boolean> {
	const db = getDb(env);
	const removed = await db.delete(loginChallenges).where(eq(loginChallenges.tokenHash, await hashSessionToken(token))).returning({ id: loginChallenges.id });
	return removed.length > 0;
}
