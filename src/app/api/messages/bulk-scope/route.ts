import { NextResponse } from "next/server";
import { requireSessionUser } from "@/lib/api/auth";
import { getEnv } from "@/lib/cloudflare";
import { readJsonBody } from "@/lib/http/request";
import { bulkScopeSchema, executeBulkScope } from "@/lib/messages/bulk-scope";

export async function POST(request: Request) {
 const env = getEnv(), { user, error } = await requireSessionUser(env, request);
 if (error) return error;
 const input = bulkScopeSchema.safeParse(await readJsonBody(request, 16384).catch(() => null));
 if (!input.success || input.data.action === "applyRule" || input.data.ruleApplication) return NextResponse.json({ error: "Invalid bulk selection scope" }, { status: 400 });
 return executeBulkScope(env, user, input.data);
}
