import { pruneMailChanges } from "./src/lib/app-sync/prune";
import { refreshPlannerStatistics } from "./src/lib/maintenance/planner-statistics";
import { isRawSweepSlot, sweepOrphanedRawMail } from "./src/lib/email/raw-sweeper";
import { recordFinalQueueFailure } from "./src/lib/queues/failures";
import { processDatabaseBackup, recoverDatabaseBackups } from "./src/lib/backups/runner";
import { safeErrorCategory } from "./src/lib/security/logging";
import { processPaperlessJob, recoverPaperlessJobs } from "./src/lib/paperless/jobs";
import { processBulkJob, recoverBulkJobs } from "./src/lib/messages/bulk-jobs";
import { withStorage } from "./src/lib/storage";
import { applyAppCachePolicy } from "./src/lib/http/cache-policy";
import vinextHandler from "vinext/server/fetch-handler";
import {
	processInboundMessage,
	storeRawToR2,
	type InboundQueueMessage,
} from "./src/lib/email/inbound";
import { processOutboundQueue, recoverOutboundJobs, type OutboundQueueMessage } from "./src/lib/email/send";
import { isInboundQueueMessage, isWebhookRetryMessage } from "./worker-utils";
import { processWebhookRetry, type WebhookRetryMessage } from "./src/lib/email/webhooks";
import { resolveIncomingMail, forwardMessage } from "./src/lib/email/incoming";
import { getSessionUser } from "./src/lib/auth/session";
import { getSessionTokenFromRequest } from "./src/lib/realtime/utils";
import { inboundAttachmentLimitReasonFromRaw } from "./src/lib/email/inbound-attachments";
import { hasValidSessionMutationOrigin } from "./src/lib/auth/origin";
import {
	forwardedMarker,
	getAccountForwardingDestination,
	isForwardedMarkerValid,
} from "./src/lib/email/account-forwarding";
import { runScheduledDatabaseBackup } from "./src/lib/backups/runner";
import { processAgentDraftJob } from "./src/lib/agent/jobs/utils";
import { runAgentMaintenance } from "./src/lib/agent/maintenance";
import { runTrashRetention } from "./src/lib/email/trash-retention";
import { runDriveTrashRetention } from "./src/lib/drive/retention";
import { forwardMatchingMailboxRules } from "./src/lib/email/rule-forwarding";
import { processMboxJob, recoverMboxJobs } from "./src/lib/import/mbox-jobs";
import { processMboxSortingJob, recoverMboxSortingJobs } from "./src/lib/import/mbox-sorting";
import { processContentAudit, recoverContentAudits } from "./src/lib/mail-sorting/audit-jobs";
import { processGmailSentSync, recoverGmailSentSync } from "./src/lib/import/gmail-sent-sync";
export { RealtimeHub } from "./src/lib/realtime/hub";

export default {
	async fetch(request: Request, rawEnv: CloudflareEnv, ctx: ExecutionContext) {
		const env = withStorage(rawEnv);
		const url = new URL(request.url);
		if (url.pathname === "/api/realtime") {
			if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
				return new Response("Expected WebSocket upgrade", { status: 426 });
			}
			if (!hasValidSessionMutationOrigin(request)) {
				return new Response("Invalid origin", { status: 403 });
			}

			const signedIn = await getSessionUser(env, getSessionTokenFromRequest(request));
			if (!signedIn || signedIn.user.disabled) {
				return new Response("Unauthorized", { status: 401 });
			}
			const { user, sessionId } = signedIn;

			const hub = env.REALTIME.getByName(user.id);
			const hubRequest = new Request("https://mailflare-realtime/connect", request);
			hubRequest.headers.set("X-Mailflare-Realtime-User", user.id);
			// The socket belongs to this session: it stops receiving once the session ends.
			hubRequest.headers.set("X-Mailflare-Realtime-Session", sessionId);
			return hub.fetch(hubRequest);
		}

		return applyAppCachePolicy(request, await vinextHandler.fetch(request, env, ctx));
	},

	async email(message: ForwardableEmailMessage, rawEnv: CloudflareEnv) {
		const env = withStorage(rawEnv);
		try {
			if (message.rawSize > 25 * 1024 * 1024) {
				message.setReject("Message rejected: raw email exceeds the 25 MiB receiving limit. Send a download link instead.");
				return;
			}
			// Domain routing rules are resolved here rather than in the queue because reject and
			// forward can only be actioned on the live ForwardableEmailMessage.
			const headers = Object.fromEntries(message.headers);
			// Only a marker this installation signed counts; a sender cannot switch forwarding off with its own header.
			const alreadyForwarded = await isForwardedMarkerValid(env, headers);
			const decision = await resolveIncomingMail(env, message.from, message.to, { alreadyForwarded });

			if (decision?.action === "reject") {
				message.setReject(decision.rejectReason ?? "Message rejected by routing rule");
				return;
			}
			const raw = await new Response(message.raw).arrayBuffer();
			const attachmentLimitReason = await inboundAttachmentLimitReasonFromRaw(raw);
			if (attachmentLimitReason) {
				message.setReject(attachmentLimitReason);
				return;
			}

			const marker = await forwardedMarker(env, headers);
			if (decision?.action === "forward" && decision.forwardTo) {
				const forwarded = await forwardMessage(message, decision.forwardTo, marker);
				// A forward rule drops the message unless it was explicitly asked to keep a copy.
				// If the forward itself failed we still store it, so mail is never silently lost.
				if (forwarded && !decision.keepCopy) return;
			}

			if (!alreadyForwarded) {
				const forwardedByRules = decision?.mailbox ? await forwardMatchingMailboxRules(env, {
					mailboxId: decision.mailbox.mailboxId, from: message.from, to: message.to, raw, headers,
				}, destination => forwardMessage(message, destination, marker)) : [];
				if (!forwardedByRules.length) {
					const forwardingDestination = await getAccountForwardingDestination(env, message.to);
					if (forwardingDestination) await forwardMessage(message, forwardingDestination, marker);
				}
			}
			const rawR2Key = await storeRawToR2(env, message.from, message.to, raw);
			const payload: InboundQueueMessage = {
				from: message.from,
				to: message.to,
				rawR2Key,
				headers,
			};
			await env.INBOUND_QUEUE.send(payload);
		} catch (err) {
			console.error("Inbound enqueue failed", safeErrorCategory(err));
			message.setReject("Processing failed");
		}
	},

	async queue(batch: MessageBatch, rawEnv: CloudflareEnv): Promise<void> {
		const env = withStorage(rawEnv);
		for (const msg of batch.messages) {
			try {
				if (typeof msg.body === "object" && msg.body !== null && (msg.body as { kind?: unknown }).kind === "database.backup" && typeof (msg.body as { jobId?: unknown }).jobId === "string") {
					await processDatabaseBackup(env, (msg.body as { jobId: string }).jobId);
				} else if (typeof msg.body === "object" && msg.body !== null && (msg.body as { kind?: unknown }).kind === "gmail.sent-sync" && typeof (msg.body as { connectionId?: unknown }).connectionId === "string") {
					await processGmailSentSync(env, (msg.body as { connectionId: string }).connectionId);
				} else if (isInboundQueueMessage(msg.body)) {
					await processInboundMessage(env, msg.body);
				} else if (typeof msg.body === "object" && msg.body !== null && (msg.body as { kind?: unknown }).kind === "import.mbox" && typeof (msg.body as { jobId?: unknown }).jobId === "string") {
					await processMboxJob(env, (msg.body as { jobId: string }).jobId);
				} else if (typeof msg.body === "object" && msg.body !== null && (msg.body as { kind?: unknown }).kind === "import.sort" && typeof (msg.body as { jobId?: unknown }).jobId === "string") {
					await processMboxSortingJob(env, (msg.body as { jobId: string }).jobId);
				} else if (typeof msg.body === "object" && msg.body !== null && (msg.body as { kind?: unknown }).kind === "paperless.document" && typeof (msg.body as { jobId?: unknown }).jobId === "string") {
					await processPaperlessJob(env, (msg.body as { jobId: string }).jobId);
				} else if (typeof msg.body === "object" && msg.body !== null && (msg.body as { kind?: unknown }).kind === "mail.content-audit" && typeof (msg.body as { jobId?: unknown }).jobId === "string") {
					await processContentAudit(env, (msg.body as { jobId: string }).jobId);
				} else if (typeof msg.body === "object" && msg.body !== null && (msg.body as { kind?: unknown }).kind === "messages.bulk" && typeof (msg.body as { jobId?: unknown }).jobId === "string") {
					await processBulkJob(env, (msg.body as { jobId: string }).jobId);
				} else if (typeof msg.body === "object" && msg.body !== null && (msg.body as { kind?: unknown }).kind === "agent.draft" && typeof (msg.body as { jobId?: unknown }).jobId === "string") {
					await processAgentDraftJob(env, (msg.body as { jobId: string }).jobId);
				} else if (isWebhookRetryMessage(msg.body)) {
					await processWebhookRetry(env, msg.body as WebhookRetryMessage);
				} else if (typeof msg.body === "object" && msg.body !== null && (msg.body as { kind?: unknown }).kind === "email.scheduled") {
					await processOutboundQueue(env, msg.body as OutboundQueueMessage);
				} else {
					throw new Error("Unknown queue message type");
				}
				msg.ack();
			} catch (err) {
				console.error("Queue processing failed", {
					attempts: msg.attempts,
					error: safeErrorCategory(err),
				});
				await recordFinalQueueFailure(env, msg.body, msg.attempts, err);
				msg.retry({ delaySeconds: 10 });
			}
		}
	},

	async scheduled(controller: ScheduledController, rawEnv: CloudflareEnv, ctx: ExecutionContext) {
		const env = withStorage(rawEnv);
		if (controller.cron === "0 2 * * *") ctx.waitUntil(runScheduledDatabaseBackup(env, new Date(controller.scheduledTime)));
		ctx.waitUntil(runAgentMaintenance(env));
		ctx.waitUntil(recoverOutboundJobs(env));
		ctx.waitUntil(recoverMboxJobs(env));
		ctx.waitUntil(recoverGmailSentSync(env));
		ctx.waitUntil(recoverDatabaseBackups(env));
		ctx.waitUntil(recoverBulkJobs(env));
		ctx.waitUntil(recoverMboxSortingJobs(env));
		ctx.waitUntil(recoverContentAudits(env));
		ctx.waitUntil(recoverPaperlessJobs(env));
		ctx.waitUntil(runTrashRetention(env, new Date(controller.scheduledTime)));
		// Drive trash is emptied once a day, with the 02:00 UTC cron; the 5-minute cron is for queue-like upkeep.
		if (controller.cron === "0 2 * * *") ctx.waitUntil(runDriveTrashRetention(env, new Date(controller.scheduledTime)));
		if (controller.cron === "0 2 * * *") ctx.waitUntil(pruneMailChanges(env, new Date(controller.scheduledTime)));
		if (controller.cron === "0 2 * * *") ctx.waitUntil(refreshPlannerStatistics(env));
		const scheduledAt = new Date(controller.scheduledTime);
		if (controller.cron === "*/5 * * * *" && isRawSweepSlot(scheduledAt)) ctx.waitUntil(sweepOrphanedRawMail(env, scheduledAt).catch((error) => console.error("Raw mail sweep failed", { error: safeErrorCategory(error) })));
	},
} satisfies ExportedHandler<CloudflareEnv>;
