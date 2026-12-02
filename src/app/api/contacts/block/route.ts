import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { requireUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { blockContact } from "@/lib/contacts/service";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { normalizeEmailAddress } from "@/lib/email/address";
import { isAddressSeenInMailbox } from "../utils";
import type { BlockContactRequest } from "./types";

export async function POST(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const body = (await request.json()) as BlockContactRequest;
	if (!body.mailboxId || !body.address?.trim()) {
		return NextResponse.json({ error: "Mailbox and contact are required" }, { status: 400 });
	}

	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, body.mailboxId);
	if (!access?.canManage) {
		return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	}
	// Blocking writes to the owner's contacts: a delegate may only block a sender of this mailbox.
	if (!access.isOwner && !(await isAddressSeenInMailbox(db, access.mailbox.id, normalizeEmailAddress(body.address), user.id))) {
		return NextResponse.json({ error: "Only the account owner can change this contact" }, { status: 403 });
	}

	const contact = await blockContact(env, {
		userId: access.mailbox.userId,
		mailboxId: access.mailbox.id,
		domainId: access.mailbox.domainId,
		address: body.address,
	});
	return NextResponse.json({ contact });
}
