import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { readJsonBody } from "@/lib/http/request";
import { issueRecoveryCodes } from "@/lib/auth/recovery-codes";
import { confirmCurrentUser, secondFactorFailureResponse } from "@/lib/auth/second-factor";
import { mfaRecoveryCodesSchema } from "@/lib/validators";

/**
 * Replace the recovery codes; the old ones stop working immediately. New codes
 * are a way in, so they need the password and a current code, like turning MFA off.
 */
export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	const parsed = mfaRecoveryCodesSchema.safeParse(await readJsonBody(request, 16 * 1024).catch(() => null));
	if (!parsed.success) return NextResponse.json({ error: "Enter your password and a code" }, { status: 400 });
	if (!auth.user.totpEnabled) {
		return NextResponse.json({ error: "Two-factor authentication is off" }, { status: 400 });
	}
	const confirmed = await confirmCurrentUser(env, request, auth.user, parsed.data, { requireCode: true });
	if (!confirmed.ok) return secondFactorFailureResponse(confirmed);
	return NextResponse.json({ recoveryCodes: await issueRecoveryCodes(env, auth.user.id) }, { headers: { "Cache-Control": "no-store" } });
}
