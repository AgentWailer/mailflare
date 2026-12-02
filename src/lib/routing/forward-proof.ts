import type { AppDatabase } from "@/db";
import { getEmailAddress } from "@/lib/email/address";
import { resolveInboundAddress } from "@/lib/email/routing";
import { listAccessibleMailboxIds } from "@/lib/mailboxes/access";
import type { SessionUser } from "@/lib/auth/types";

/**
 * Whether a forward target lies outside the user's own mail. It is inside only when mail to it
 * would be stored in a mailbox the user can open (a mailbox, an alias, or a catch-all storing
 * there). Owning the domain is not enough: an unclaimed address on it may be routed anywhere.
 */
export async function isExternalForwardTarget(db: AppDatabase, user: Pick<SessionUser, "id" | "email" | "role">, forwardTo: string): Promise<boolean> {
	const address = getEmailAddress(forwardTo).trim().toLowerCase();
	if (address.lastIndexOf("@") < 1) return true;
	const decision = await resolveInboundAddress(db, address);
	if (decision?.action !== "store" || !decision.mailbox) return true;
	return !(await listAccessibleMailboxIds(db, user)).includes(decision.mailbox.mailboxId);
}
