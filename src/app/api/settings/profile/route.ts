import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { ZodError } from "zod";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { requireSessionUser } from "@/lib/api/auth";
import { authorizeSecurityChange } from "@/lib/auth/step-up";
import { notifyPreviousRecoveryAddress } from "@/lib/auth/recovery-notice";
import { readJsonBody } from "@/lib/http/request";
import { getLicenseEntitlements } from "@/lib/licenses/service";
import { syncPersonalIdentity } from "@/lib/profile/sync";
import type { UpdateProfileInput } from "./types";
import { parseUpdateProfileBody } from "./utils";
import { pointsToNewAddress } from "@/lib/auth/step-up-utils";

export async function PATCH(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	const user = auth.user;
	let body: unknown;
	let parsed: UpdateProfileInput;
	try {
		body = await readJsonBody(request, 16 * 1024);
		parsed = parseUpdateProfileBody(body);
	} catch (err) {
		if (err instanceof ZodError) {
			return NextResponse.json({ error: err.flatten() }, { status: 400 });
		}
		return NextResponse.json({ error: "Invalid request" }, { status: 400 });
	}

	const db = getDb(env);
	const canForwardEmail = (await getLicenseEntitlements(env)).canForwardEmail;
	if (!canForwardEmail && parsed.forwardingEmail && parsed.forwardingEmail !== user.forwardingEmail) {
		return NextResponse.json({ error: "A Pro or Team license is required for email forwarding" }, { status: 403 });
	}
	const forwardingEmail = parsed.forwardingEmail === undefined ? user.forwardingEmail : parsed.forwardingEmail;
	// Whoever receives the reset links can take the account over, and a forwarding address gets a
	// copy of all mail: pointing either somewhere new needs the password (and code) again.
	if (pointsToNewAddress(user.resetEmail, parsed.resetEmail) || pointsToNewAddress(user.forwardingEmail, forwardingEmail)) {
		const refused = await authorizeSecurityChange(env, user, body);
		if (refused) return refused;
	}
	await syncPersonalIdentity(db, {
		userId: user.id,
		name: parsed.name,
		avatarKey: user.avatarKey,
	});
	await db
		.update(users)
		.set({ resetEmail: parsed.resetEmail, forwardingEmail })
		.where(eq(users.id, user.id));
	if ((user.resetEmail ?? null) !== parsed.resetEmail) {
		await notifyPreviousRecoveryAddress(env, { email: user.email, previousResetEmail: user.resetEmail, nextResetEmail: parsed.resetEmail });
	}

	return NextResponse.json({
		user: {
			id: user.id,
			email: user.email,
			name: parsed.name,
			resetEmail: parsed.resetEmail,
			forwardingEmail,
			canForwardEmail,
		},
	});
}
