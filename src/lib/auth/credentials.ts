import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { agentSendApprovals, apiKeys } from "@/db/schema";
import { deleteUserSessions } from "@/lib/auth/session";

/**
 * End everything that can act for the account without its password: every API
 * key (JMAP mail apps, `/api/v1` integrations, MCP keys, and with them the
 * ChatGPT connector's OAuth grant, which is bound to an MCP key) and every
 * session except `keepSessionToken` (web sign-ins and the iPhone app's device
 * sessions, whose notification addresses go with them). Used after a password
 * change or reset and when two-factor sign-in is switched off.
 */
export async function revokeUserCredentials(env: CloudflareEnv, userId: string, keepSessionToken?: string): Promise<void> {
	const db = getDb(env);
	const keys = db.select({ id: apiKeys.id }).from(apiKeys).where(eq(apiKeys.userId, userId));
	await db.batch([
		// A send a revoked key proposed is no longer the owner's request.
		db.update(agentSendApprovals).set({ status: "cancelled" }).where(and(inArray(agentSendApprovals.requestKeyId, keys), eq(agentSendApprovals.status, "pending"))),
		// MCP OAuth grants and key mailbox lists go with their key (ON DELETE CASCADE).
		db.delete(apiKeys).where(eq(apiKeys.userId, userId)),
	]);
	await deleteUserSessions(env, userId, keepSessionToken);
}
