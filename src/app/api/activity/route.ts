import { parsePagination } from "@/lib/pagination";
import { desc, inArray, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { auditLogs, users } from "@/db/schema";
import { assertPrimaryAdmin } from "@/lib/auth/admin";
import { requireUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";

export async function GET(request: Request) {
	const env = getEnv();
	const admin = await requireUser(env, request);
	try {
		assertPrimaryAdmin(admin);
	} catch {
		return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	}

	const url = new URL(request.url);
	const pagination = parsePagination(url.searchParams, 100, 200);
	if (!pagination) return NextResponse.json({ error: "Invalid limit or offset" }, { status: 400 });
	const { limit, offset } = pagination;
	const rows = await getDb(env)
		.select({
			id: auditLogs.id,
			action: auditLogs.action,
			metadata: auditLogs.metadata,
			createdAt: auditLogs.createdAt,
			actorEmail: users.email,
		})
		.from(auditLogs)
		.leftJoin(users, eq(users.id, auditLogs.actorUserId))
		.where(inArray(auditLogs.action, ["auth.login", "auth.logout", "account.deleted"]))
		.orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
		.limit(limit)
		.offset(offset);

	return NextResponse.json({ activities: rows });
}
