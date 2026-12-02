import { isReauthErrorBody } from "./step-up-utils";
import type { ReauthErrorBody, ReauthProof } from "./step-up-types";

/** A route asked for the password (and code) before it makes a security change. */
export class ReauthRequiredError extends Error {
	constructor(readonly answer: ReauthErrorBody) {
		super(answer.error);
		this.name = "ReauthRequiredError";
	}
}

/** The person closed the confirmation dialog: nothing was changed and there is nothing to report. */
export class ReauthCancelledError extends Error {
	constructor() {
		super("Confirmation cancelled");
		this.name = "ReauthCancelledError";
	}
}

/** Call with a route's parsed answer before reporting its error, so the confirmation can be asked for. */
export function throwIfReauthRequired(data: unknown): void {
	if (isReauthErrorBody(data)) throw new ReauthRequiredError(data);
}

/** Adds the proof to a request body when there is one. */
export function withReauthProof<T extends object>(body: T, proof?: ReauthProof): T & { reauth?: ReauthProof } {
	return proof ? { ...body, reauth: proof } : body;
}
