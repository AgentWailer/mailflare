import { NextResponse } from "next/server";
import type { users } from "@/db/schema";
import { checkSecondFactor } from "@/lib/auth/mfa";
import { claimLoginChallengeAttempt, consumeLoginChallenge } from "@/lib/auth/login-challenge";
import { verifyPassword } from "@/lib/auth/password";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { releaseSecondFactorAttempt, reserveSecondFactorAttempt } from "@/lib/auth/second-factor-attempts";
import { MAX_CHALLENGE_ATTEMPTS } from "@/lib/auth/second-factor-attempts-utils";
import type { SecondFactorCheck, SecondFactorMethod, SecondFactorOutcome, SecondFactorReservation } from "@/lib/auth/second-factor-types";

type UserRow = typeof users.$inferSelect;
type Failure = Extract<SecondFactorOutcome<object>, { ok: false }>;

const EXPIRED = "This sign-in attempt has expired. Start again.";

function refusal(reservation: Extract<SecondFactorReservation, { ok: false }>): Failure {
	if (reservation.reason === "disabled") return { ok: false, status: 403, error: "Account disabled" };
	const minutes = Math.ceil(reservation.retryAfterSeconds / 60);
	return { ok: false, status: 429, error: `Too many wrong codes. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`, retryAfterSeconds: reservation.retryAfterSeconds };
}

function mismatch(check: Extract<SecondFactorCheck, { ok: false }>, status: 400 | 401): Failure {
	return { ok: false, status, error: check.reason === "used" ? "That code was already used. Wait for the next one." : "That code did not match" };
}

/**
 * The second step of a sign-in, on the web and in the app: the code counts
 * against the challenge (burnt after five) and against the account (five wrong
 * codes per 15 minutes across all challenges and addresses) before it is
 * checked, and a TOTP code is accepted only once.
 */
export async function verifyLoginChallengeCode(
	env: CloudflareEnv,
	challengeToken: string,
	code: string,
): Promise<SecondFactorOutcome<{ user: UserRow; method: SecondFactorMethod }>> {
	const challenge = await claimLoginChallengeAttempt(env, challengeToken);
	if (!challenge) return { ok: false, status: 401, error: EXPIRED };
	const reservation = await reserveSecondFactorAttempt(env, challenge.userId);
	if (!reservation.ok) return refusal(reservation);
	const check = await checkSecondFactor(env, reservation.user, code);
	if (!check.ok) {
		if (challenge.attempt < MAX_CHALLENGE_ATTEMPTS) return mismatch(check, 401);
		await consumeLoginChallenge(env, challengeToken);
		return { ok: false, status: 401, error: "Too many wrong codes. Start the sign-in again." };
	}
	await releaseSecondFactorAttempt(env, reservation.user.id);
	// Two right answers to one challenge (a code and a recovery code, say) make one session.
	if (!(await consumeLoginChallenge(env, challengeToken))) return { ok: false, status: 401, error: EXPIRED };
	return { ok: true, user: reservation.user, method: check.method };
}

/**
 * Re-authentication of a signed-in user before a sensitive change: the current
 * password, and a code when two-factor sign-in is on. Codes go through the same
 * per-account limit and single use as a sign-in.
 */
export async function confirmCurrentUser(
	env: CloudflareEnv,
	request: Request,
	user: Pick<UserRow, "id" | "passwordHash" | "totpEnabled" | "totpSecret">,
	input: { password?: string | null; code?: string | null },
	options: { requireCode?: boolean } = {},
): Promise<SecondFactorOutcome<{ method: SecondFactorMethod | null }>> {
	if (!(await allowLoginAttempt(env, request))) return { ok: false, status: 429, error: "Too many attempts. Try again shortly.", retryAfterSeconds: 60 };
	if (!input.password || !verifyPassword(input.password, user.passwordHash)) return { ok: false, status: 400, error: "Password is incorrect" };
	const codeNeeded = options.requireCode || (user.totpEnabled && !!user.totpSecret);
	if (!codeNeeded) return { ok: true, method: null };
	const code = input.code?.trim();
	if (!code) return { ok: false, status: 400, error: "Enter a code from your authenticator app" };
	const reservation = await reserveSecondFactorAttempt(env, user.id);
	if (!reservation.ok) return refusal(reservation);
	const check = await checkSecondFactor(env, reservation.user, code);
	if (!check.ok) return mismatch(check, 400);
	await releaseSecondFactorAttempt(env, user.id);
	return { ok: true, method: check.method };
}

/** The JSON answer for a refused step, with `Retry-After` when there is one. */
export function secondFactorFailureResponse(failure: Failure): NextResponse {
	const headers: Record<string, string> = { "Cache-Control": "no-store" };
	if (failure.retryAfterSeconds) headers["Retry-After"] = String(failure.retryAfterSeconds);
	return NextResponse.json({ error: failure.error }, { status: failure.status, headers });
}
