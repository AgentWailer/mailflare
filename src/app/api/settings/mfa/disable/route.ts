import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { readJsonBody } from "@/lib/http/request";
import { disableMfa } from "@/lib/auth/mfa";
import { revokeUserCredentials } from "@/lib/auth/credentials";
import { confirmCurrentUser, secondFactorFailureResponse } from "@/lib/auth/second-factor";
import { getSessionTokenFromRequestHeaders } from "@/lib/auth/session";
import { mfaDisableSchema } from "@/lib/validators";

/**
 * Turning MFA off needs both factors, so a stolen session alone cannot do it.
 * Without the second factor, sessions and API keys made under it end; this session stays.
 */
export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	const parsed = mfaDisableSchema.safeParse(await readJsonBody(request, 16 * 1024).catch(() => null));
	if (!parsed.success) return NextResponse.json({ error: "Enter your password and a code" }, { status: 400 });
	if (!auth.user.totpEnabled) return NextResponse.json({ error: "Two-factor authentication is off" }, { status: 400 });
	const confirmed = await confirmCurrentUser(env, request, auth.user, parsed.data, { requireCode: true });
	if (!confirmed.ok) return secondFactorFailureResponse(confirmed);
	await disableMfa(env, auth.user.id);
	await revokeUserCredentials(env, auth.user.id, getSessionTokenFromRequestHeaders(request));
	return NextResponse.json({ ok: true });
}
