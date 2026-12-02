import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { MAX_ACCOUNT_SECOND_FACTOR_FAILURES, SECOND_FACTOR_WINDOW_MS, secondsUntilWindowEnds } from "@/lib/auth/second-factor-attempts-utils";
import type { SecondFactorReservation } from "@/lib/auth/second-factor-types";

/**
 * Count a second-factor attempt against the account before its code is checked,
 * so parallel guesses from many addresses count too. The counting is one
 * conditional update: of any number of concurrent requests, no more than the
 * allowance get through in one window. A correct code gives its attempt back
 * (`releaseSecondFactorAttempt`); wrong ones stay until the window is over.
 */
export async function reserveSecondFactorAttempt(env: CloudflareEnv, userId: string): Promise<SecondFactorReservation> {
	const db = getDb(env);
	const now = Date.now();
	const windowOver = or(isNull(users.mfaFailureWindowStartedAt), lt(users.mfaFailureWindowStartedAt, new Date(now - SECOND_FACTOR_WINDOW_MS)));
	const [user] = await db
		.update(users)
		.set({
			mfaFailedAttempts: sql`case when ${windowOver} then 1 else ${users.mfaFailedAttempts} + 1 end`,
			mfaFailureWindowStartedAt: sql`case when ${windowOver} then ${Math.floor(now / 1000)} else ${users.mfaFailureWindowStartedAt} end`,
		})
		.where(and(eq(users.id, userId), eq(users.disabled, false), or(windowOver, lt(users.mfaFailedAttempts, MAX_ACCOUNT_SECOND_FACTOR_FAILURES))))
		.returning();
	if (user) return { ok: true, user };
	const [current] = await db
		.select({ disabled: users.disabled, startedAt: users.mfaFailureWindowStartedAt })
		.from(users)
		.where(eq(users.id, userId))
		.limit(1);
	if (!current || current.disabled) return { ok: false, reason: "disabled" };
	return { ok: false, reason: "locked", retryAfterSeconds: secondsUntilWindowEnds(current.startedAt, now) };
}

/** A correct code is not a failed attempt. */
export async function releaseSecondFactorAttempt(env: CloudflareEnv, userId: string): Promise<void> {
	await getDb(env)
		.update(users)
		.set({ mfaFailedAttempts: sql`max(${users.mfaFailedAttempts} - 1, 0)` })
		.where(eq(users.id, userId));
}
