import { and, eq, or, sql, type AnyColumn } from "drizzle-orm";
import type { getDb } from "@/db";
import { contacts, messages } from "@/db/schema";
import { getContactId } from "@/lib/contacts/utils";
import { addressListIncludes } from "@/lib/email/address";
import { draftsVisibleTo } from "@/lib/email/draft-access";

type Db = ReturnType<typeof getDb>;

export async function getContactByEmail(db: Db, userId: string, email: string) {
	const [contact] = await db
		.select()
		.from(contacts)
		.where(and(eq(contacts.userId, userId), eq(contacts.email, email)))
		.limit(1);
	return contact ?? null;
}

export function toContactDetails(contact: Awaited<ReturnType<typeof getContactByEmail>>) {
	if (!contact) return null;
	const { avatarKey, ...details } = contact;
	return { ...details, hasAvatar: !!avatarKey };
}

export async function saveManualContactName(
	db: Db,
	input: { userId: string; email: string; displayName: string },
) {
	const existing = await getContactByEmail(db, input.userId, input.email);
	if (existing) {
		await db
			.update(contacts)
			.set({ displayName: input.displayName, source: "manual" })
			.where(eq(contacts.id, existing.id));
		return { ...existing, displayName: input.displayName, source: "manual" as const };
	}

	const id = getContactId(input.userId, input.email);
	await db.insert(contacts).values({
		id,
		userId: input.userId,
		email: input.email,
		displayName: input.displayName,
		source: "manual",
	});
	return getContactByEmail(db, input.userId, input.email);
}

const escapeLike = (value: string) => value.replace(/[!%_]/g, "!$&");
const containsLike = (column: AnyColumn, pattern: string) => sql`${column} like ${pattern} escape '!'`;

/**
 * Contacts belong to the user who owns the mailbox, so a shared mailbox's contacts are its creator's whole
 * address book. Anyone else may only see or change a contact whose address appears as sender, To or Cc on
 * mail of this mailbox they can read (another user's drafts do not count).
 */
export async function isAddressSeenInMailbox(db: Db, mailboxId: string, email: string, viewerId: string): Promise<boolean> {
	if (!email) return false;
	// The LIKE only narrows candidates (wildcards in the address are escaped); the verdict is an exact address match.
	const pattern = `%${escapeLike(email)}%`;
	const rows = await db
		.select({ fromAddr: messages.fromAddr, toAddr: messages.toAddr, ccAddr: messages.ccAddr })
		.from(messages)
		.where(and(
			eq(messages.mailboxId, mailboxId),
			or(containsLike(messages.fromAddr, pattern), containsLike(messages.toAddr, pattern), containsLike(messages.ccAddr, pattern)),
			draftsVisibleTo(viewerId),
		))
		.limit(50);
	return rows.some((row) => [row.fromAddr, row.toAddr, row.ccAddr].some((value) => addressListIncludes(value, email)));
}
