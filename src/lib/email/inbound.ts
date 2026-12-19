import { getScheduledDeliveryState } from "@/lib/email/scheduled";
import { ruleMessageContent } from "@/lib/email/rule-content";
import { safeErrorCategory } from "@/lib/security/logging";
import { paperlessOutbox, enqueuePaperlessMessage } from "@/lib/paperless/jobs";
import { classifyIncomingMail } from "@/lib/mail-sorting/classifier";
import { shouldNotifyMail } from "@/lib/mail-sorting/categories";
import { messageLabels } from "@/db/schema";
import { prepareSpamContent } from "@/lib/spam/tokenizer";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, outboundJobs, users } from "@/db/schema";
import { newId } from "@/lib/ids";
import { buildSnippet, parseRawMime } from "@/lib/email/parse";
import { boundParsedEmail } from "@/lib/email/inbound-limits";
import { isForwardedMarkerValid } from "@/lib/email/account-forwarding";
import { resolveInboundAddress, resolveInboxRuleDestination } from "@/lib/email/routing";
import { dispatchWebhooks } from "@/lib/email/webhooks";
import { getMessageContactNames, upsertContactFromAddress } from "@/lib/contacts/service";
import { getEmailAddress } from "@/lib/email/address";
import { sendMailboxAutoReply } from "@/lib/email/auto-reply";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { listMessageAttachments, storeMessageAttachments } from "@/lib/email/attachments";
import { inboundAttachmentLimitReason } from "@/lib/email/inbound-attachments";
import { inboundMessageId } from "@/lib/email/inbound-id";
import { getMessageHeaderMetadata } from "@/lib/email/unsubscribe";
import { resolveThreadId } from "@/lib/email/threading";
import { normalizeMessageId } from "@/lib/email/thread-lookup";
import type { SessionUser } from "@/lib/auth/types";
import { analyzeSpam } from "@/lib/spam/engine";
import { getReputationKeys } from "@/lib/spam/analyzers/reputation";
import { recordReputationObservation } from "@/lib/spam/repository";
import {
	getMailboxNotificationUserIds,
	notifyUsersOfNewMessage,
} from "@/lib/realtime/utils";
import { scheduleAutoDraft } from "@/lib/agent/jobs/utils";
import { isOthersDraft } from "@/lib/email/draft-access";
import { sharedLinkFieldFor } from "@/lib/email/shared-links";

export type InboundQueueMessage = {
	from: string;
	to: string;
	rawR2Key: string;
	headers?: Record<string, string>;
};

export async function processInboundMessage(
	env: CloudflareEnv,
	payload: InboundQueueMessage,
): Promise<void> {
	const db = getDb(env);
	// The sender is passed so that sender-based block rules resolve the same way here as they
	// do in the Worker email handler.
	// Same loop guard as the email handler, so the queue reaches the decision the handler acted on.
	const decision = await resolveInboundAddress(db, payload.to, payload.from, { alreadyForwarded: await isForwardedMarkerValid(env, payload.headers ?? {}) });

	// Nothing references the raw object on these paths, so keep it from piling up in storage.
	const dropRaw = () => env.BUCKET.delete(payload.rawR2Key).catch((error) => console.error("Raw cleanup failed", safeErrorCategory(error)));

	if (!decision) {
		console.warn("No routing for inbound address");
		await dropRaw();
		return;
	}

	if (decision.action === "reject") {
		console.warn("Rejected inbound");
		await dropRaw();
		return;
	}

	// A forward decision reaches the queue when the rule keeps a copy or the forward failed
	// (the email handler stores it then, so mail is never silently lost); either way it is
	// stored if there is a mailbox to store it in.
	if (!decision.mailbox) {
		await dropRaw();
		return;
	}
	// D1 can otherwise choose a mailbox index and read every MIME/body row
	// before concluding that this new object has not been received before.
	const [stored] = await db.select({ id: sql<string>`${messages.id}` })
		.from(sql`${messages} indexed by messages_raw_r2_key_idx`).where(and(
		eq(messages.mailboxId, decision.mailbox.mailboxId),
		eq(messages.rawR2Key, payload.rawR2Key),
	)).limit(1);
	if (stored) {
		try {
			const [existing] = await db.select().from(messages).where(eq(messages.id, stored.id)).limit(1);
			if (existing && Date.now() - existing.createdAt.getTime() < 30 * 60_000) await scheduleAutoDraft(env, { mailboxId: decision.mailbox.mailboxId, sourceMessageId: existing.id, ownerUserId: decision.mailbox.userId, sender: existing.fromAddr, headers: payload.headers, status: existing.category === "primary" ? existing.status : "archived", folderId: existing.folderId, spamVerdict: existing.spamVerdict, spamAnalysisError: existing.spamAnalysisError });
		} catch (error) { console.error("Auto-draft recovery failed", safeErrorCategory(error)); }
		return;
	}

	const raw = await env.BUCKET.get(payload.rawR2Key);
	if (!raw) {
		console.error(`Missing R2 object: ${payload.rawR2Key}`);
		return;
	}

	const buffer = await raw.arrayBuffer();
	let parsed: Awaited<ReturnType<typeof parseRawMime>>;
	try {
		// Stored fields are bounded so an odd or hostile message is kept (the original stays in raw MIME)
		// instead of failing the insert and being retried until it is dropped.
		parsed = boundParsedEmail(await parseRawMime(buffer));
	} catch (error) {
		// Deterministic: a retry would repeat the same expensive parse, so drop the message.
		console.warn("Inbound MIME rejected", safeErrorCategory(error));
		await dropRaw();
		return;
	}
	const attachmentLimitReason = inboundAttachmentLimitReason(parsed.attachments);
	if (attachmentLimitReason) {
		console.warn("Inbound attachment limit reached");
		await env.BUCKET.delete(payload.rawR2Key);
		return;
	}
	const messageId = await inboundMessageId(payload.rawR2Key);
	const snippet = buildSnippet(parsed.text, parsed.html);
	const deliveredAddress = getEmailAddress(payload.to) || `${decision.mailbox.localPart}@${decision.mailbox.hostname}`;
	// Keep the whole To header for reply-all and mailbox rules. Delivery and
	// webhooks continue to use the envelope recipient.
	const toAddr = parsed.toAddr ?? payload.to;
	const fromAddr = parsed.fromAddr ?? payload.from;
	const destination = await resolveInboxRuleDestination(db, {
		mailboxId: decision.mailbox.mailboxId,
		toAddress: payload.to,
		originalToAddress: parsed.toAddr,
		fromAddress: fromAddr,
		subject: parsed.subject,
		content: ruleMessageContent(parsed.text, parsed.html, snippet),
	});
	let spamAnalysis: Awaited<ReturnType<typeof analyzeSpam>> | null = null;
	let spamAnalysisError: string | null = null;
	const [owner] = await db.select({ enabled: users.spamProtectionEnabled }).from(users).where(eq(users.id, decision.mailbox.userId)).limit(1);
	if (owner?.enabled !== false) {
		try {
			spamAnalysis = await analyzeSpam(db, {
				mailboxId: decision.mailbox.mailboxId,
				userId: decision.mailbox.userId,
				envelopeFrom: payload.from,
				headers: payload.headers,
				message: parsed,
			});
		} catch (error) {
			spamAnalysisError = error instanceof Error ? error.message.slice(0, 300) : "Spam analysis failed";
			console.error(`Spam analysis failed for ${messageId}`, safeErrorCategory(error));
		}
	}
	if (destination.status === "spam" && spamAnalysis) {
		spamAnalysis = {
			score: 100,
			verdict: "spam",
			signals: [{ id: "mailbox_rule_spam", score: 100, reason: "A mailbox rule marked this message as spam" }],
			fingerprint: spamAnalysis?.fingerprint ?? "",
		};
	}
	let status = destination.status === "received" && spamAnalysis?.verdict === "spam"
		? "spam"
		: destination.status;
	// Attaching source labels must not bypass spam and category classification.
	const sorting = destination.matched && (destination.category || destination.folderId)
		? { category: destination.category ?? "primary", source: "rule", reason: "mailbox_rule" }
		: status !== "received"
			? { category: "primary" as const, source: "rule", reason: status }
			: await classifyIncomingMail(env, {
				mailboxId: decision.mailbox.mailboxId,
				userId: decision.mailbox.userId,
				sender: fromAddr,
				recipient: payload.to,
				subject: parsed.subject,
				text: prepareSpamContent(parsed).visibleText,
				spamScore: spamAnalysis?.score ?? 0,
				headers: payload.headers,
			});
 if ("spam" in sorting && sorting.spam) status = "spam";
 const category = sorting.category;
 const folderId = status === "spam" ? null : destination.folderId;
	// A contact the database cannot hold (e.g. an over-long address) must not lose the mail.
	const contact = await upsertContactFromAddress(env, {
		userId: decision.mailbox.userId,
		address: fromAddr,
		source: "inbound",
		// Spam senders are strangers at best; do not announce them to Gravatar.
		lookupAvatar: status !== "spam" && status !== "trash",
	}).catch((error) => {
		console.error("Inbound contact upsert failed", safeErrorCategory(error));
		return null;
	});
	let threadId: string;
	try {
		threadId = await resolveThreadId(db, {
			mailboxId: decision.mailbox.mailboxId,
			messageId: parsed.messageId,
			inReplyTo: parsed.inReplyTo,
			references: parsed.references,
			// In-Reply-To is the sender's choice; only a participant may join an existing conversation.
			senderAddress: getEmailAddress(fromAddr),
		});
	} catch (error) {
		console.error("Inbound thread lookup failed", safeErrorCategory(error));
		threadId = normalizeMessageId(parsed.messageId) ?? newId("thr");
	}

	try {
		const inserted = await db.insert(messages).values({
			id: messageId,
			userId: decision.mailbox.userId,
			mailboxId: decision.mailbox.mailboxId,
			folderId,
			category,
			sortingDecision: JSON.stringify(sorting),
			direction: "inbound",
			providerMessageId: parsed.messageId,
			fromAddr,
			toAddr,
			ccAddr: parsed.ccAddr,
			replyTo: parsed.replyTo,
			headerMetadata: parsed.headerMetadata,
			subject: parsed.subject,
			snippet,
			textBody: parsed.text,
			htmlBody: parsed.html,
			rawR2Key: payload.rawR2Key,
			status,
			threadId,
			inReplyTo: parsed.inReplyTo,
			references: parsed.references.length ? parsed.references.join(" ") : null,
			spamScore: spamAnalysis?.score ?? null,
			spamVerdict: spamAnalysis?.verdict ?? null,
			spamSignals: spamAnalysis ? JSON.stringify(spamAnalysis.signals) : null,
			spamAnalyzedAt: spamAnalysis ? new Date() : null,
			spamAnalysisError,
		}).onConflictDoNothing().returning({ id: messages.id });
		if (!inserted.length) return;
		if (destination.labelIds?.length) await db.insert(messageLabels).values(destination.labelIds.map(folderId=>({messageId,folderId}))).onConflictDoNothing();

		await storeMessageAttachments(env, messageId, parsed.attachments);
		if (destination.labelIds?.length) {
			await env.DB.batch(paperlessOutbox(env,decision.mailbox.mailboxId,messageId,null,destination.labelIds));
			await enqueuePaperlessMessage(env,decision.mailbox.mailboxId,messageId);
		}
		if (spamAnalysis) {
			try {
				await recordReputationObservation(env, decision.mailbox.mailboxId, getReputationKeys(parsed, spamAnalysis.fingerprint));
			} catch (error) {
				console.error(`Spam reputation observation failed for ${messageId}`, safeErrorCategory(error));
			}
			console.info(JSON.stringify({
				messageId,
				spamScore: spamAnalysis.score,
				verdict: spamAnalysis.verdict,
				signals: spamAnalysis.signals.map((signal) => signal.id),
			}));
		}
	} catch (error) {
		await db.delete(messages).where(eq(messages.id, messageId));
		throw error;
	}

	if (shouldNotifyMail({status,folderId,category})) {
		try {
			await sendMailboxAutoReply(env, {
				mailboxId: decision.mailbox.mailboxId,
				userId: decision.mailbox.userId,
				deliveredAddress,
				fromAddress: fromAddr,
				incomingMessageId: parsed.messageId,
				headers: payload.headers,
			});
		} catch (error) {
			console.error(`Auto-reply failed for mailbox ${decision.mailbox.mailboxId}`, safeErrorCategory(error));
		}
	}

	{
		const notificationUserIds = await getMailboxNotificationUserIds(
			env,
			decision.mailbox.mailboxId,
			decision.mailbox.userId,
		);
		await notifyUsersOfNewMessage(env, notificationUserIds, {
			type: "new_message",
			silent: !shouldNotifyMail({status,folderId,category}),
			messageId,
			mailboxId: decision.mailbox.mailboxId,
			from: fromAddr,
			fromName: contact?.displayName ?? null,
			subject: parsed.subject,
		});
	}
	// Spam and blocked mail carry an unauthenticated From; consumers acting on it would be fooled.
	if (status !== "spam" && status !== "trash") {
		await dispatchWebhooks(env, decision.mailbox.userId, "message.inbound", {
			messageId,
			from: fromAddr,
			to: payload.to,
			cc: parsed.ccAddr ?? undefined,
			subject: parsed.subject,
			threadId,
			spamScore: spamAnalysis?.score,
			spamVerdict: spamAnalysis?.verdict,
		});
	}
	try {
		await scheduleAutoDraft(env, { mailboxId: decision.mailbox.mailboxId, sourceMessageId: messageId, ownerUserId: decision.mailbox.userId, sender: fromAddr, headers: payload.headers, status: category === "primary" ? status : "archived", folderId, spamVerdict: spamAnalysis?.verdict, spamAnalysisError });
	} catch (error) { console.error("Auto-draft scheduling failed", safeErrorCategory(error)); }
}

export async function storeRawToR2(
	env: CloudflareEnv,
	from: string,
	to: string,
	raw: ArrayBuffer,
): Promise<string> {
	const key = `inbound/${Date.now()}-${newId()}.eml`;
	await env.BUCKET.put(key, raw, {
		httpMetadata: { contentType: "message/rfc822" },
		customMetadata: { from, to },
	});
	return key;
}

export async function getMessageWithBody(env: CloudflareEnv, userId: string, messageId: string) {
	const db = getDb(env);
	const [message] = await db
		.select()
		.from(messages)
		.where(eq(messages.id, messageId))
		.limit(1);
	if (!message || message.userId !== userId) return null;
	const contactNames = await getMessageContactNames(env, userId, message.fromAddr, message.toAddr);
	const attachments = await listMessageAttachments(env, messageId);
	const { unsubscribeUrl, replyTo } = await getMessageHeaderMetadata(env, message.rawR2Key, message.headerMetadata);
	message.replyTo ??= replyTo;
	const [scheduledJob] = message.direction === "outbound" && message.status === "queued"
		? await db
			.select({ scheduledAt: outboundJobs.scheduledAt })
			.from(outboundJobs)
			.where(and(eq(outboundJobs.messageId, messageId), eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.scheduledAt)))
			.limit(1)
		: [];
	return {
		...messageDetailPayload(message, contactNames),
		attachments,
		unsubscribeUrl,
		scheduledAt: scheduledJob?.scheduledAt?.toISOString() ?? null,
	};
}

export async function getMessageWithBodyForUser(env: CloudflareEnv, user: SessionUser, messageId: string, mark?: (stage: string) => void,
	measure?: <T>(name: string, task: Promise<T>) => Promise<T>) {
	const db = getDb(env);
	const [message] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);
	mark?.("lookup");
	if (!message?.mailboxId || isOthersDraft(message, user.id)) return null;
	const access = await getMailboxAccessLevel(db, user, message.mailboxId);
	mark?.("access");
	if (!access?.canRead) return null;
	const timed = measure ?? (<T>(_name: string, task: Promise<T>) => task);
	const [contactNames, attachments, headerMetadata, scheduledState, sharedLinkField] = await Promise.all([
		timed("contacts", getMessageContactNames(env, message.userId, message.fromAddr, message.toAddr)),
		timed("attachments", listMessageAttachments(env, messageId)),
		timed("headers", getMessageHeaderMetadata(env, message.rawR2Key, message.headerMetadata)),
		timed("delivery", message.direction === "outbound" ? getScheduledDeliveryState(db, messageId) : Promise.resolve({})),
		sharedLinkFieldFor(env, message),
	]);
	const { unsubscribeUrl, replyTo } = headerMetadata;
	message.replyTo ??= replyTo;
	mark?.("metadata");
	return { ...messageDetailPayload(message, contactNames), attachments, unsubscribeUrl, ...scheduledState, ...sharedLinkField };
}

/** Serialize each body once; raw storage pointers stay on the server. */
function messageDetailPayload(message: typeof messages.$inferSelect, contactNames: Awaited<ReturnType<typeof getMessageContactNames>>) {
	// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Omit the internal storage pointer instead of exposing it in the public payload.
	const { textBody, htmlBody, rawR2Key: _raw, headerMetadata: _headers, ...metadata } = message;
	return { message: { ...metadata, ...contactNames }, body: { textBody, htmlBody } };
}

export async function getMessageMetadataForUser(env: CloudflareEnv, user: SessionUser, messageId: string) {
	const db = getDb(env);
	const [message] = await db
		.select({ id: messages.id, direction: messages.direction, mailboxId: messages.mailboxId, rawR2Key: messages.rawR2Key, headerMetadata: messages.headerMetadata, status: messages.status, userId: messages.userId })
		.from(messages)
		.where(eq(messages.id, messageId))
		.limit(1);
	if (!message?.mailboxId || isOthersDraft(message, user.id)) return null;
	const access = await getMailboxAccessLevel(db, user, message.mailboxId);
	if (!access?.canRead) return null;
	const [attachments, headerMetadata, sharedLinkField] = await Promise.all([
		listMessageAttachments(env, messageId),
		getMessageHeaderMetadata(env, message.rawR2Key, message.headerMetadata),
		sharedLinkFieldFor(env, message),
	]);
	return { attachments, ...headerMetadata, ...sharedLinkField };
}
