import { and, eq, ne } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { domains, mailboxAliases, mailboxes } from "@/db/schema";
import { requireUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { deleteEmailRoutingRuleForAddress, ensureEmailRoutingRuleToWorker } from "@/lib/cloudflare-api";
import { normalizeRecipientLocalPart } from "@/lib/email/recipient-address";
import { newId } from "@/lib/ids";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { getAllDomainsLocalParts } from "@/lib/mailboxes/domain-addresses";
import { createMailboxAliasSchema } from "@/lib/validators";
import type { MailboxRouteParams } from "../types";

async function getManagedMailbox(
	db: ReturnType<typeof getDb>,
	user: Awaited<ReturnType<typeof requireUser>>,
	mailboxId: string,
) {
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canManage) return null;
	const [mailbox] = await db
		.select({ id: mailboxes.id, domainId: mailboxes.domainId, localPart: mailboxes.localPart })
		.from(mailboxes)
		.where(eq(mailboxes.id, mailboxId))
		.limit(1);
	return mailbox ?? null;
}

async function getDomainOwnerId(db: ReturnType<typeof getDb>, domainId: string) {
	const [domain] = await db
		.select({ userId: domains.userId })
		.from(domains)
		.where(eq(domains.id, domainId))
		.limit(1);
	return domain?.userId ?? null;
}

/** An alias is a new address, so it follows the rule for creating a mailbox on the domain. */
function canCreateAddressesOn(user: Awaited<ReturnType<typeof requireUser>>, domainOwnerId: string) {
	return domainOwnerId === user.id || (user.canManageMailboxes && !!user.createdByUserId && domainOwnerId === user.createdByUserId);
}

function listMailboxAliases(db: ReturnType<typeof getDb>, mailboxId: string) {
	return db
		.select({
			id: mailboxAliases.id,
			domainId: mailboxAliases.domainId,
			localPart: mailboxAliases.localPart,
			hostname: domains.hostname,
			createdAt: mailboxAliases.createdAt,
		})
		.from(mailboxAliases)
		.innerJoin(domains, eq(mailboxAliases.domainId, domains.id))
		.where(eq(mailboxAliases.mailboxId, mailboxId));
}

export async function GET(request: Request, { params }: MailboxRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	const db = getDb(env);
	const mailbox = await getManagedMailbox(db, user, id);
	if (!mailbox) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });

	const ownerId = await getDomainOwnerId(db, mailbox.domainId);
	const [aliases, availableDomains] = await Promise.all([
		listMailboxAliases(db, id),
		ownerId && canCreateAddressesOn(user, ownerId)
			? db
					.select({ id: domains.id, hostname: domains.hostname })
					.from(domains)
					.where(and(eq(domains.userId, ownerId), eq(domains.status, "active")))
			: Promise.resolve([]),
	]);

	return NextResponse.json({ aliases, availableDomains });
}

export async function POST(request: Request, { params }: MailboxRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	const parsed = createMailboxAliasSchema.safeParse(await request.json());
	if (!parsed.success) {
		return NextResponse.json({ error: "Enter a valid alias username and domain" }, { status: 400 });
	}

	const db = getDb(env);
	const mailbox = await getManagedMailbox(db, user, id);
	if (!mailbox) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });

	const ownerId = await getDomainOwnerId(db, mailbox.domainId);
	const [domain] = ownerId && canCreateAddressesOn(user, ownerId)
		? await db
				.select({ id: domains.id, hostname: domains.hostname, zoneId: domains.zoneId })
				.from(domains)
				.where(and(
					eq(domains.id, parsed.data.domainId),
					eq(domains.userId, ownerId),
					eq(domains.status, "active"),
				))
				.limit(1)
		: [];
	if (!domain || !ownerId) return NextResponse.json({ error: "Domain not found" }, { status: 404 });

	const { localPart } = parsed.data;
	// Compared as inbound routing compares addresses, so "j.doe" and "jdoe+x" count as "jdoe".
	const wanted = normalizeRecipientLocalPart(localPart);
	const [domainMailboxes, domainAliases, allDomains] = await Promise.all([
		db.select({ localPart: mailboxes.localPart }).from(mailboxes).where(eq(mailboxes.domainId, domain.id)),
		db.select({ localPart: mailboxAliases.localPart }).from(mailboxAliases).where(eq(mailboxAliases.domainId, domain.id)),
		getAllDomainsLocalParts(db, ownerId, id),
	]);
	if (domainMailboxes.some((item) => normalizeRecipientLocalPart(item.localPart) === wanted)) {
		return NextResponse.json({ error: "A mailbox already uses this address" }, { status: 409 });
	}
	if (domainAliases.some((item) => normalizeRecipientLocalPart(item.localPart) === wanted)) {
		return NextResponse.json({ error: "An alias already uses this address" }, { status: 409 });
	}
	// An address another mailbox receives through "Use all domains" would be taken over by the alias.
	if (allDomains.has(wanted)) {
		return NextResponse.json({ error: "Another mailbox already receives this address" }, { status: 409 });
	}

	const aliasId = newId("als");
	const inserted = await db
		.insert(mailboxAliases)
		.values({
			id: aliasId,
			mailboxId: id,
			domainId: domain.id,
			localPart,
		})
		.onConflictDoNothing()
		.returning({ id: mailboxAliases.id });
	if (inserted.length === 0) {
		return NextResponse.json({ error: "An alias already uses this address" }, { status: 409 });
	}

	try {
		await ensureEmailRoutingRuleToWorker(env, domain.zoneId, `${localPart}@${domain.hostname}`);
	} catch (error) {
		console.error("ensureEmailRoutingRuleToWorker", error);
		await db.delete(mailboxAliases).where(eq(mailboxAliases.id, aliasId));
		return NextResponse.json(
			{ error: "Failed to create the Cloudflare Email Routing rule for this alias. Please try again." },
			{ status: 502 },
		);
	}

	const aliases = await listMailboxAliases(db, id);
	return NextResponse.json({ aliases });
}

export async function DELETE(request: Request, { params }: MailboxRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	const aliasId = new URL(request.url).searchParams.get("aliasId");
	if (!aliasId) return NextResponse.json({ error: "Alias is required" }, { status: 400 });

	const db = getDb(env);
	const mailbox = await getManagedMailbox(db, user, id);
	if (!mailbox) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });

	const [alias] = await db
		.select({
			id: mailboxAliases.id,
			domainId: mailboxAliases.domainId,
			localPart: mailboxAliases.localPart,
			hostname: domains.hostname,
			zoneId: domains.zoneId,
		})
		.from(mailboxAliases)
		.innerJoin(domains, eq(mailboxAliases.domainId, domains.id))
		.where(and(eq(mailboxAliases.id, aliasId), eq(mailboxAliases.mailboxId, id)))
		.limit(1);
	if (!alias) return NextResponse.json({ error: "Alias not found" }, { status: 404 });

	// Keep the Cloudflare rule when the address still resolves through a
	// use-all-domains mailbox or another mailbox's alias on the same address.
	const [domainAliasMailbox] = await db
		.select({ id: mailboxes.id })
		.from(mailboxes)
		.where(and(
			eq(mailboxes.localPart, alias.localPart),
			eq(mailboxes.useAllDomains, true),
			eq(mailboxes.disabled, false),
			ne(mailboxes.id, id),
		))
		.limit(1);

	if (!domainAliasMailbox) {
		try {
			await deleteEmailRoutingRuleForAddress(env, alias.zoneId, `${alias.localPart}@${alias.hostname}`);
		} catch (error) {
			console.error("deleteEmailRoutingRuleForAddress", error);
			return NextResponse.json(
				{ error: "Failed to remove the Cloudflare Email Routing rule for this alias. Please try again." },
				{ status: 502 },
			);
		}
	}

	await db.delete(mailboxAliases).where(eq(mailboxAliases.id, aliasId));
	const aliases = await listMailboxAliases(db, id);
	return NextResponse.json({ aliases });
}
