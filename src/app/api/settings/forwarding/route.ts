import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { requireSessionUser } from "@/lib/api/auth";
import { authorizeSecurityChange } from "@/lib/auth/step-up";
import { getEnv } from "@/lib/cloudflare";
import { readJsonBody } from "@/lib/http/request";
import { getLicenseEntitlements } from "@/lib/licenses/service";
import { pointsToNewAddress } from "@/lib/auth/step-up-utils";
import type { UpdateForwardingEmailInput } from "./types";
import { parseUpdateForwardingEmailBody } from "./utils";

export async function PATCH(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	const user = auth.user;
	let body: unknown;
	let input: UpdateForwardingEmailInput;
	try {
		body = await readJsonBody(request, 16 * 1024);
		input = parseUpdateForwardingEmailBody(body);
	} catch (error) {
		if (error instanceof ZodError) {
			return NextResponse.json({ error: error.flatten() }, { status: 400 });
		}
		return NextResponse.json({ error: "Invalid request" }, { status: 400 });
	}

	if (!(await getLicenseEntitlements(env)).canForwardEmail) {
		return NextResponse.json({ error: "A Pro or Team license is required for email forwarding" }, { status: 403 });
	}
	// A forwarding address receives a copy of all mail: a new one needs the password (and code) again.
	if (pointsToNewAddress(user.forwardingEmail, input.forwardingEmail)) {
		const refused = await authorizeSecurityChange(env, user, body);
		if (refused) return refused;
	}

	await getDb(env)
		.update(users)
		.set({ forwardingEmail: input.forwardingEmail })
		.where(eq(users.id, user.id));

	return NextResponse.json({ forwardingEmail: input.forwardingEmail });
}
