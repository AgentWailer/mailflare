import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { webhooks } from "@/db/schema";
import { requireSessionUser } from "@/lib/api/auth";
import { isPrimaryAdmin } from "@/lib/auth/admin";
import { getEnv } from "@/lib/cloudflare";
import { parseWebhookEvents } from "@/lib/email/webhooks";

/** Loads a webhook owned by the caller, or the 404 response to return instead. */
export async function loadOwnedWebhook(request: Request, id: string) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return { error: auth.error } as const;
	const user = auth.user;
	if (!isPrimaryAdmin(user)) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) } as const;
	const db = getDb(env);
	const [hook] = await db
		.select()
		.from(webhooks)
		.where(and(eq(webhooks.id, id), eq(webhooks.userId, user.id)))
		.limit(1);

	if (!hook) {
		return { error: NextResponse.json({ error: "Webhook not found" }, { status: 404 }) } as const;
	}
	return { env, db, user, hook, error: null } as const;
}

/** True when an update sends content to a new URL, adds an event, or switches the webhook back on. */
export function webhookUpdateWidens(
	hook: { url: string; events: string; enabled: boolean },
	update: { url?: string; events?: string[]; enabled?: boolean },
): boolean {
	if (update.url !== undefined && update.url !== hook.url) return true;
	if (update.enabled === true && !hook.enabled) return true;
	if (update.events) {
		const current = new Set(parseWebhookEvents(hook.events));
		if (update.events.some((event) => !current.has(event))) return true;
	}
	return false;
}
