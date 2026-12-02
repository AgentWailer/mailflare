import { safeErrorCategory } from "@/lib/security/logging";
import { getDb } from "@/db";
import { recordRuleMatch, resolveInboundAddress, type RoutingDecision } from "@/lib/email/routing";
import { MAILFLARE_FORWARDED_HEADER } from "@/lib/email/account-forwarding";

/**
 * Resolves the routing decision for a live inbound message. Used by the Worker `email`
 * handler, where `forward()` and `setReject()` are still available on the message.
 *
 * Never throws: a routing failure must not stop mail from being stored.
 */
export async function resolveIncomingMail(
	env: CloudflareEnv,
	from: string,
	to: string,
	options: { alreadyForwarded?: boolean } = {},
): Promise<RoutingDecision | null> {
	try {
		const db = getDb(env);
		const decision = await resolveInboundAddress(db, to, from, options);
		if (decision?.ruleId) {
			await recordRuleMatch(db, decision.ruleId).catch(() => undefined);
		}
		return decision;
	} catch (error) {
		console.error("Routing resolution failed", safeErrorCategory(error));
		return null;
	}
}

/**
 * Forwards to a Cloudflare Email Routing destination address. Returns whether the forward
 * succeeded so the caller can decide to still store the message.
 *
 * The destination must be a verified destination address in Cloudflare Email Routing.
 */
export async function forwardMessage(
	message: ForwardableEmailMessage,
	destination: string,
	marker: string,
): Promise<boolean> {
	try {
		const headers = new Headers();
		headers.set(MAILFLARE_FORWARDED_HEADER, marker);
		await message.forward(destination, headers);
		return true;
	} catch (error) {
		console.error("Forwarding failed", safeErrorCategory(error));
		return false;
	}
}
