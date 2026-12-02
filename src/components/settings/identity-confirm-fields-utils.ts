import type { IdentityConfirmation } from "./identity-confirm-fields-types";

export const EMPTY_IDENTITY_CONFIRMATION: IdentityConfirmation = { password: "", code: "" };

/** Whether a form holding these fields has what every server check needs; the code is checked there. */
export function isIdentityConfirmationComplete(value: IdentityConfirmation): boolean {
	return value.password.length > 0;
}
