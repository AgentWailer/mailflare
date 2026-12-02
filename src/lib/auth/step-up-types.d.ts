/** What a request carries to prove that the signed-in person is changing a security setting. */
export type ReauthProof = {
	password: string;
	/** A code from the authenticator app, or a recovery code; needed when two-factor sign-in is on. */
	code?: string;
};

/**
 * Why a security change was refused:
 * - `reauth_required`: no proof was sent (or the second factor is missing);
 * - `reauth_failed`: the password or the code did not match;
 * - `reauth_rate_limited`: too many attempts in a short time.
 */
export type ReauthErrorCode = "reauth_required" | "reauth_failed" | "reauth_rate_limited";

export type ReauthErrorBody = {
	error: string;
	code: ReauthErrorCode;
	/** Whether the account asks for a code from the authenticator app as well. */
	totpRequired: boolean;
};

/** The parts of an account a step-up check reads. */
export type ReauthUser = {
	id: string;
	passwordHash: string;
	totpEnabled: boolean;
	totpSecret: string | null;
};
