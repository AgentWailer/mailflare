import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { messages } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { getFilesOrigin } from "@/lib/email/large-file-policy";
import { getSharedLinkSummary, revokeSharedLink } from "@/lib/email/shared-links";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import type { SessionUser } from "@/lib/auth/types";

type SharedLinkRouteParams = {
	params: Promise<{ messageId: string }>;
};

const noStore = { "Cache-Control": "private, no-store" };

/** The message and the user's access to its mailbox, or null when the user may not read it. */
async function readableMessage(env: CloudflareEnv, user: SessionUser, messageId: string) {
	const db = getDb(env);
	const [message] = await db.select({ id: messages.id, mailboxId: messages.mailboxId, direction: messages.direction })
		.from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!message?.mailboxId) return null;
	const access = await getMailboxAccessLevel(db, user, message.mailboxId);
	return access?.canRead ? { message, access } : null;
}

async function summaryOf(env: CloudflareEnv, messageId: string) {
	const origin = getFilesOrigin(env);
	return origin ? getSharedLinkSummary(env, messageId, origin) : null;
}

/** The sent message's download link: its address, expiry, whether it was ended, and each file's downloads. */
export async function GET(request: Request, { params }: SharedLinkRouteParams) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

	const { messageId } = await params;
	const found = await readableMessage(env, user, messageId);
	const sharedLink = found?.message.direction === "outbound" ? await summaryOf(env, messageId) : null;
	if (!sharedLink) return NextResponse.json({ error: "Not found" }, { status: 404, headers: noStore });
	return NextResponse.json({ sharedLink }, { headers: noStore });
}

/** Ends the link at once; the files host then shows the neutral expired page. Needs the right to send from the mailbox. */
export async function DELETE(request: Request, { params }: SharedLinkRouteParams) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

	const { messageId } = await params;
	const found = await readableMessage(env, user, messageId);
	if (!found || found.message.direction !== "outbound") return NextResponse.json({ error: "Not found" }, { status: 404 });
	if (!found.access.canSendAs && !found.access.canSendOnBehalf) {
		return NextResponse.json({ error: "You cannot end links of this mailbox" }, { status: 403 });
	}
	const revoked = await revokeSharedLink(env, messageId);
	const sharedLink = await summaryOf(env, messageId);
	if (!revoked && !sharedLink) return NextResponse.json({ error: "Not found" }, { status: 404 });
	return NextResponse.json({ ok: true, sharedLink }, { headers: noStore });
}
