import { validLabelIds } from "@/lib/mail-sorting/labels";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { folders, routingRules } from "@/db/schema";
import { requireSessionUser } from "@/lib/api/auth";
import { getEnv } from "@/lib/cloudflare";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { routingRuleSchema } from "@/lib/validators";
import type { RoutingRuleRouteParams } from "./types";
import { hasRuleSourceMessage } from "@/lib/email/mailbox-rule-validation";
import { RuleForwardingError, validateRuleForwardingTarget } from "@/lib/email/rule-forwarding";
import { authorizeSecurityChange } from "@/lib/auth/step-up";
import { forwardRuleWidens } from "@/lib/routing/forward-proof-utils";
import { isExternalForwardTarget } from "@/lib/routing/forward-proof";

export async function PATCH(request: Request, { params }: RoutingRuleRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const {user,error} = await requireSessionUser(env,request);
 if(error)return error;
	const body: unknown = await request.json().catch(()=>null);
	const parsed = routingRuleSchema.safeParse(body);
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}

	const db = getDb(env);
	const [rule] = await db.select().from(routingRules).where(eq(routingRules.id, id)).limit(1);
	if (rule?.scope !== "mailbox" || !rule.mailboxId || rule.mailboxId !== parsed.data.mailboxId) {
		return NextResponse.json({ error: "Rule not found" }, { status: 404 });
	}
	const access = await getMailboxAccessLevel(db, user, rule.mailboxId);
	if (!access?.canManage) {
		return NextResponse.json({ error: "Rule not found" }, { status: 404 });
	}
	if (!(await hasRuleSourceMessage(db, rule.mailboxId, parsed.data.sourceMessageId))) return NextResponse.json({error:"Source message not found"},{status:404});

	const destination = parsed.data.destination ?? (parsed.data.folderId ? `folder:${parsed.data.folderId}` : "");
	const systemAction = destination === "spam" || destination === "trash" ? destination : null;
	const folderId = destination.startsWith("folder:") ? destination.slice("folder:".length) : null;
	if (parsed.data.forwardTo) {
		if (systemAction) return NextResponse.json({error:"forwarding_status_conflict"},{status:400});
		try { if (parsed.data.enabled) await validateRuleForwardingTarget(env, db, access.mailbox, parsed.data.forwardTo); }
		catch (error) { return NextResponse.json({error:error instanceof RuleForwardingError ? error.code : "forwarding_unavailable"},{status:error instanceof RuleForwardingError && error.code !== "forwarding_unavailable" ? 400 : 503}); }
	}
	if (parsed.data.action === "forward" && !parsed.data.forwardTo) return NextResponse.json({error:"forwarding_unverified"},{status:400});
	if (!systemAction && !folderId && destination !== "keep" && !parsed.data.category && !parsed.data.labelIds.length && !parsed.data.skipInbox && !parsed.data.forwardTo) {
		return NextResponse.json({ error: "Destination is required" }, { status: 400 });
	}
	if (folderId) {
		const [folder] = await db
			.select()
			.from(folders)
			.where(and(eq(folders.id, folderId), eq(folders.mailboxId, rule.mailboxId)))
			.limit(1);
		if (!folder) {
			return NextResponse.json({ error: "Folder not found" }, { status: 404 });
		}
	}

	const labelIds = [...new Set(parsed.data.labelIds)];
 if((await validLabelIds(db, parsed.data.mailboxId,labelIds)).length!==labelIds.length) return NextResponse.json({error:"Label not found"},{status:404});
	// Pointing a forward at a new outside address, switching one back on or widening what it
	// matches sends more mail out: confirm it. Switching it off or re-saving it needs nothing.
	const forwardTo = parsed.data.forwardTo ?? null;
	const next = {
		action: forwardTo ? "forward" : systemAction ?? "store", forwardTo, enabled: parsed.data.enabled, mailboxId: rule.mailboxId,
		matchField: parsed.data.matchField, matchOperator: parsed.data.matchOperator, matchValue: parsed.data.matchValue,
		conditions: JSON.stringify(parsed.data.conditions), conditionMode: parsed.data.conditionMode,
	};
	if (forwardTo && forwardRuleWidens(rule, next) && await isExternalForwardTarget(db, user, forwardTo)) {
		const refused = await authorizeSecurityChange(env, user, body);
		if (refused) return refused;
	}
	await db
		.update(routingRules)
		.set({
			pattern: parsed.data.matchValue.trim(),
			matchField: parsed.data.matchField,
			matchOperator: parsed.data.matchOperator,
			matchValue: parsed.data.matchValue.trim(),
			action: parsed.data.forwardTo ? "forward" : systemAction ?? "store",
			folderId,
			forwardTo: parsed.data.forwardTo ?? null,
			keepCopy: !!parsed.data.forwardTo,
			priority: parsed.data.priority,
 enabled:parsed.data.enabled,
 conditions:JSON.stringify(parsed.data.conditions),conditionMode:parsed.data.conditionMode,
 labelIds:JSON.stringify(labelIds),category:parsed.data.category??null,skipInbox:parsed.data.skipInbox,
		})
		.where(eq(routingRules.id, id));

	return NextResponse.json({ ok: true });
}

export async function DELETE(request: Request, { params }: RoutingRuleRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const {user,error} = await requireSessionUser(env,request);
 if(error)return error;
	const db = getDb(env);
	const [rule] = await db.select().from(routingRules).where(eq(routingRules.id, id)).limit(1);
	if (rule?.scope !== "mailbox" || !rule.mailboxId) {
		return NextResponse.json({ error: "Rule not found" }, { status: 404 });
	}
	const access = await getMailboxAccessLevel(db, user, rule.mailboxId);
	if (!access?.canManage) {
		return NextResponse.json({ error: "Rule not found" }, { status: 404 });
	}

	await db.delete(routingRules).where(eq(routingRules.id, id));

	return NextResponse.json({ ok: true });
}
