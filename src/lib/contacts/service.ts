import { inIdSet } from "@/lib/db/id-set";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { contacts, routingRules } from "@/db/schema";
import { getFirstEmailAddressEntry, normalizeEmailAddress } from "@/lib/email/address";
import type { BlockContactInput, ContactInput, MessageContactNames } from "@/lib/contacts/types";
import { getContactId, getContactNameFromAddress } from "@/lib/contacts/utils";
import { importGravatarAvatar } from "@/lib/contacts/gravatar";

export async function upsertContactFromAddress(env: CloudflareEnv, input: ContactInput) {
	const email = normalizeEmailAddress(input.address);
	if (!email) return null;

	const displayName = getContactNameFromAddress(input.address);
	const db = getDb(env);
	const [existing] = await db
		.select()
		.from(contacts)
		.where(and(eq(contacts.userId, input.userId), eq(contacts.email, email)))
		.limit(1);
	const now = new Date();

	if (existing) {
		const nextDisplayName = getNextDisplayName(existing.displayName, existing.source, displayName, input.source);
		const nextSource = existing.source === "manual" || (existing.source === "outbound" && input.source === "inbound")
			? existing.source
			: input.source;

		await db
			.update(contacts)
			.set({
				displayName: nextDisplayName,
				source: nextSource,
				lastSeenAt: now,
			})
			.where(eq(contacts.id, existing.id));
		return { ...existing, displayName: nextDisplayName, source: nextSource, lastSeenAt: now };
	}

	const id = getContactId(input.userId, email);
	await db.insert(contacts).values({
		id,
		userId: input.userId,
		email,
		displayName,
		source: input.source,
		lastSeenAt: now,
	}).onConflictDoNothing(); // Two messages from a new sender can be processed at once.
	// The lookup tells a third party that this address mailed us; spam and trash senders are skipped.
	const avatarKey = input.lookupAvatar === false ? null : await importGravatarAvatar(env, input.userId, email);
	if (avatarKey) {
		await db.update(contacts).set({ avatarKey }).where(eq(contacts.id, id));
	}

	const [created] = await db.select().from(contacts).where(eq(contacts.id, id)).limit(1);
	return created ?? null;
}

/** Only user-chosen names override message headers. Automatically collected
 * contacts can share an address across many people (for example LinkedIn), so
 * their latest name must never rename previously received messages. */
export async function getContactMaps(env: CloudflareEnv, userId: string, addresses: string[]) {
	const emails = [...new Set(addresses.map(normalizeEmailAddress).filter(Boolean))];
	const names = new Map<string, string>();
	const avatars = new Map<string, boolean>();
	const db = getDb(env);
	// A full list page has at most 200 parties. Keep longer conversations bounded.
	for (let offset = 0; offset < emails.length; offset += 200) {
		const rows = await db.select({
			email: contacts.email, displayName: contacts.displayName,
			source: contacts.source, avatarKey: contacts.avatarKey,
		}).from(contacts).where(and(eq(contacts.userId, userId), inIdSet(contacts.email, emails.slice(offset, offset + 200))));
		for (const contact of rows) {
			if (contact.source === "manual" && contact.displayName) names.set(contact.email, contact.displayName);
			avatars.set(contact.email, !!contact.avatarKey);
		}
	}
	return { names, avatars };
}

export async function getContactDisplayNameMap(env: CloudflareEnv, userId: string, addresses: string[]) {
	return (await getContactMaps(env, userId, addresses)).names;
}

export async function getMessageContactNames(
	env: CloudflareEnv,
	userId: string,
	fromAddr: string,
	toAddr: string,
): Promise<MessageContactNames> {
	// `toAddr` may be a full recipient list; the name shown belongs to the first one.
	const firstTo = getFirstEmailAddressEntry(toAddr);
	const fromEmail = normalizeEmailAddress(fromAddr);
	const toEmail = normalizeEmailAddress(firstTo);
	const { names, avatars } = await getContactMaps(env, userId, [fromAddr, firstTo]);
	return {
		fromContactName: names.get(fromEmail) ?? null,
		toContactName: names.get(toEmail) ?? null,
		fromContactHasAvatar: avatars.get(fromEmail) ?? false,
		toContactHasAvatar: avatars.get(toEmail) ?? false,
	};
}

export async function blockContact(env: CloudflareEnv, input: BlockContactInput) {
	const email = normalizeEmailAddress(input.address);
	if (!email) throw new Error("Contact email is required");

	const db = getDb(env);
	const contactId = getContactId(input.userId, email);
	const [existingContact] = await db
		.select()
		.from(contacts)
		.where(and(eq(contacts.userId, input.userId), eq(contacts.email, email)))
		.limit(1);
	if (existingContact) {
		await db.update(contacts).set({ blocked: true }).where(eq(contacts.id, existingContact.id));
	} else {
		await db.insert(contacts).values({
			id: contactId,
			userId: input.userId,
			email,
			displayName: getContactNameFromAddress(input.address),
			source: "inbound",
			blocked: true,
			lastSeenAt: new Date(),
		});
		const avatarKey = await importGravatarAvatar(env, input.userId, email);
		if (avatarKey) {
			await db.update(contacts).set({ avatarKey }).where(eq(contacts.id, contactId));
		}
	}

	const [existingRule] = await db
		.select()
		.from(routingRules)
		.where(
			and(
				eq(routingRules.mailboxId, input.mailboxId),
				eq(routingRules.matchField, "email"),
				eq(routingRules.matchOperator, "exact"),
				eq(routingRules.matchValue, email),
				eq(routingRules.action, "trash"),
			),
		)
		.limit(1);
	if (!existingRule) {
		await db.insert(routingRules).values({
			id: `block:${input.mailboxId}:${email}`,
			userId: input.userId,
			domainId: input.domainId,
			pattern: email,
			matchField: "email",
			matchOperator: "exact",
			matchValue: email,
			mailboxId: input.mailboxId,
			action: "trash",
			priority: 100,
		});
	}

	return { email, blocked: true };
}

function getNextDisplayName(existingName: string | null, source: string, nextName: string | null, incomingSource: string): string | null {
	if (source === "manual") return existingName;
	// A sender chooses its own From name, so inbound mail may name a contact but never rename one.
	if (incomingSource === "inbound" && existingName) return existingName;
	if (nextName) return nextName;
	return existingName;
}
