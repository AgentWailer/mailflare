import type { users } from "@/db/schema";

type UserRow = typeof users.$inferSelect;

export type SecondFactorMethod = "totp" | "recovery";

/** An attempt counted against the account, or why none may be made now. */
export type SecondFactorReservation =
	| { ok: true; user: UserRow }
	| { ok: false; reason: "disabled" }
	| { ok: false; reason: "locked"; retryAfterSeconds: number };

/** A code checked once: `used` is a TOTP code whose time step was already accepted. */
export type SecondFactorCheck = { ok: true; method: SecondFactorMethod } | { ok: false; reason: "mismatch" | "used" };

/** The outcome of a step that asks for a code (and maybe the password), ready to answer with. */
export type SecondFactorOutcome<T> =
	| ({ ok: true } & T)
	| { ok: false; status: 400 | 401 | 403 | 429; error: string; retryAfterSeconds?: number };
