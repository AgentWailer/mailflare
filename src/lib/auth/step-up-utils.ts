import type { ReauthErrorBody, ReauthErrorCode, ReauthProof } from "./step-up-types";

/** The request field that carries the proof. Nested, so it cannot collide with a route's own `password`. */
export const REAUTH_FIELD = "reauth";

const MAX_PASSWORD_LENGTH = 1024;
const MAX_CODE_LENGTH = 32;

/** Reads `{ reauth: { password, code } }` from a parsed JSON body; anything malformed counts as absent. */
export function readReauthProof(body: unknown): ReauthProof | null {
	if (!body || typeof body !== "object") return null;
	const proof = (body as Record<string, unknown>)[REAUTH_FIELD];
	if (!proof || typeof proof !== "object") return null;
	const { password, code } = proof as Record<string, unknown>;
	if (typeof password !== "string" || !password || password.length > MAX_PASSWORD_LENGTH) return null;
	const trimmedCode = typeof code === "string" ? code.replace(/\s+/g, "") : "";
	return {
		password,
		...(trimmedCode && trimmedCode.length <= MAX_CODE_LENGTH ? { code: trimmedCode } : {}),
	};
}

const MESSAGES: Record<ReauthErrorCode, string> = {
	reauth_required: "Confirm this change with your password",
	reauth_failed: "The password or code did not match",
	reauth_rate_limited: "Too many attempts. Wait a minute and try again.",
};

export function reauthErrorBody(code: ReauthErrorCode, totpRequired: boolean): ReauthErrorBody {
	return { error: MESSAGES[code], code, totpRequired };
}

/** True for an answer a route gives when it wants the proof (or a better one). */
export function isReauthErrorBody(value: unknown): value is ReauthErrorBody {
	if (!value || typeof value !== "object") return false;
	const code = (value as { code?: unknown }).code;
	return code === "reauth_required" || code === "reauth_failed" || code === "reauth_rate_limited";
}

const normalise = (value: string | null | undefined) => value?.trim().toLowerCase() || null;

/**
 * True when a new address would start receiving something: reset links (recovery address) or a
 * copy of all mail (forwarding address). That needs the step-up proof; removing one does not,
 * since it sends nothing anywhere.
 */
export function pointsToNewAddress(current: string | null | undefined, next: string | null | undefined): boolean {
	const target = normalise(next);
	return target !== null && target !== normalise(current);
}
