import { getDb } from "@/db";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";

/** Drive routes: the session resolver also refuses cross-site cookie mutations. */
export async function authorizeDrive(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return { error } as const;
	return { env, db: getDb(env), user, error: null } as const;
}
