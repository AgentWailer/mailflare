import { parsePagination } from "@/lib/pagination";
import { and, desc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { webhookDeliveries } from "@/db/schema";
import { loadOwnedWebhook } from "../utils";
import type { WebhookRouteParams } from "../types";

const MAX_PAYLOAD_PREVIEW = 2000;

export async function GET(request: Request, { params }: WebhookRouteParams) {
	const { id } = await params;
	const loaded = await loadOwnedWebhook(request, id);
	if (loaded.error) return loaded.error;

	const url = new URL(request.url);
	const pagination = parsePagination(url.searchParams, 25, 100);
	if (!pagination) return NextResponse.json({ error: "Invalid limit or offset" }, { status: 400 });
	const { limit, offset } = pagination;
	const status = url.searchParams.get("status");

	const rows = await loaded.db
		.select()
		.from(webhookDeliveries)
		.where(and(eq(webhookDeliveries.webhookId, id), status ? eq(webhookDeliveries.status, status) : undefined))
		.orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
		.limit(limit)
		.offset(offset);

	return NextResponse.json({
		deliveries: rows.map((row) => ({
			id: row.id,
			eventType: row.eventType,
			status: row.status,
			attempts: row.attempts,
			maxAttempts: loaded.hook.maxAttempts,
			responseStatus: row.responseStatus,
			error: row.error,
			durationMs: row.durationMs,
			lastAttemptAt: row.lastAttemptAt,
			nextRetryAt: row.nextRetryAt,
			createdAt: row.createdAt,
			payload: row.payload.slice(0, MAX_PAYLOAD_PREVIEW),
		})),
	});
}
