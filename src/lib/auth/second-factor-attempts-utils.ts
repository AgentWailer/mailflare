/** Wrong second-factor codes one account may enter per window, across every challenge and address. */
export const MAX_ACCOUNT_SECOND_FACTOR_FAILURES = 5;
export const SECOND_FACTOR_WINDOW_MS = 15 * 60 * 1000;
/** Codes one login challenge may take before it is burnt and the password is asked again. */
export const MAX_CHALLENGE_ATTEMPTS = 5;

/** Seconds until a failure window that started at `startedAt` is over, at least one. */
export function secondsUntilWindowEnds(startedAt: Date | null, now: number = Date.now()): number {
	if (!startedAt) return 1;
	return Math.max(1, Math.ceil((startedAt.getTime() + SECOND_FACTOR_WINDOW_MS - now) / 1000));
}
