import { NextResponse } from "next/server";
import { checkSecondFactor } from "@/lib/auth/mfa";
import { releaseSecondFactorAttempt, reserveSecondFactorAttempt } from "@/lib/auth/second-factor-attempts";
import { verifyPassword } from "@/lib/auth/password";
import { readReauthProof, reauthErrorBody } from "./step-up-utils";
import type { ReauthErrorCode, ReauthUser } from "./step-up-types";

function refuse(code: ReauthErrorCode, totpRequired: boolean) {
	return NextResponse.json(reauthErrorBody(code, totpRequired), { status: code === "reauth_rate_limited" ? 429 : 403 });
}

/** Guessing passwords through a stolen session is throttled per account, not per address. */
async function allowReauthAttempt(env: CloudflareEnv, userId: string): Promise<boolean> {
	if (!env.LOGIN_RATE_LIMIT) return true;
	try {
		return (await env.LOGIN_RATE_LIMIT.limit({ key: `reauth:${userId}` })).success;
	} catch (error) {
		console.warn("Re-authentication rate limiter unavailable", error);
		return true;
	}
}

/**
 * Step-up for a change that would let whoever holds a session keep the account or its mail:
 * where reset links or forwarded copies go, forward rules to outside addresses, webhooks.
 *
 * The request body carries `{ reauth: { password, code } }`: the current password, and a code
 * from the authenticator app (or a recovery code) when two-factor sign-in is on. This is the
 * proof MFA disable already asks for, so a stolen cookie or app token alone is not enough.
 *
 * Returns null when the change may go ahead, otherwise the answer to send (403, 429 when throttled).
 */
export async function authorizeSecurityChange(env: CloudflareEnv, user: ReauthUser, body: unknown): Promise<Response | null> {
	const totpRequired = user.totpEnabled && !!user.totpSecret;
	const proof = readReauthProof(body);
	// Asked for before the password is checked, so the answer never tells whether the password was right.
	if (!proof || (totpRequired && !proof.code)) return refuse("reauth_required", totpRequired);
	if (!(await allowReauthAttempt(env, user.id))) return refuse("reauth_rate_limited", totpRequired);
	if (!user.passwordHash || !verifyPassword(proof.password, user.passwordHash)) return refuse("reauth_failed", totpRequired);
	if (!totpRequired) return null;
	// The code goes through the same per-account limit and single use as a sign-in (second-factor.ts):
	// five wrong codes per 15 minutes across every path, and a TOTP code is accepted only once.
	const reservation = await reserveSecondFactorAttempt(env, user.id);
	if (!reservation.ok) return refuse(reservation.reason === "locked" ? "reauth_rate_limited" : "reauth_failed", totpRequired);
	const check = await checkSecondFactor(env, reservation.user, proof.code ?? "");
	if (!check.ok) return refuse("reauth_failed", totpRequired);
	await releaseSecondFactorAttempt(env, user.id);
	return null;
}
