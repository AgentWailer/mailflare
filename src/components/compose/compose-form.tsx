"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import { ChevronDown, ChevronUp, CircleAlert, FileText, Forward, Link2, Maximize2, Minimize2, Minus, Paperclip, Reply, Trash2, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useLanguage } from "@/components/language-provider";
import { announceFailure, announceStatus } from "@/lib/status-announcer";
import type { TranslationKey } from "@/lib/i18n/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tooltip } from "@/components/ui/tooltip";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { recoveryKey, readRecovery, writeRecovery } from "./draft-recovery";
import type { DraftPayload } from "@/app/api/drafts/types";
import { authFetch, getClientSessionToken } from "@/lib/auth/client";
import { formatEmailAddress, getEmailAddress } from "@/lib/email/address";
import { cn } from "@/lib/utils";
import { SendReview } from "@/components/agent/send-review";
import type { ReviewSnapshot } from "@/components/agent/send-review-types";
import { buildSendFormData, fetchDraft, formatAttachmentSize } from "./utils";
import { RecipientFields } from "./recipient-fields";
import { useOptionalCompose } from "./compose-context";
import { SendWarningDialog } from "./send-warning-dialog";
import { getSendWarnings } from "./send-warnings-utils";
import type { SendWarning } from "./send-warnings-types";
import { invalidateRecipientDirectory, isKnownCorrespondent, knownRecipientDirectory, loadRecipientDirectoryAnswer, useRecipientDirectory } from "./use-recipient-directory";
import type { RecipientCandidate } from "@/lib/contacts/recipient-directory-types";
import { readUndoSendSeconds } from "./use-undo-send";
import type { ComposePrefill } from "./mailto-utils";
import { addressChipClassName, addressLabelClassName, addressRowClassName } from "./address-field-styles";
import { RichTextEditor } from "./rich-text-editor";
import { ScheduleSendMenu } from "./schedule-send-menu";
import { composeSendError } from "./send-error";
import { useComposeScrollLock } from "./use-compose-scroll-lock";
import { useComposeViewport } from "./use-compose-viewport";
import {
	applyMailboxSignatureHtml,
	authoredPlainText,
	hasAuthoredPicture,
	hasMeaningfulHtml,
	htmlToPlainText,
	joinQuotedHtml,
	splitQuotedHtml,
	textToHtml,
} from "./rich-text-utils";
import { forgetReplyStartRecipients, replyStartRecipients } from "./reply-seen-utils";
import { headerToRecipients, isValidRecipient, moveRecipientsToBcc, recipientsToHeader } from "./recipient-utils";
import type { RecipientFields as RecipientLines } from "./recipient-utils";
import type { ComposeAttachment, ComposeStoredAttachment, ComposeThreading } from "./types";
import type { ComposeAttachmentPolicy } from "./attachment-policy-types";
import { useIsMobile } from "@/components/sidebar-mobile-utils";
import { DEFAULT_LINK_EXPIRY, LINK_EXPIRY_OPTIONS, planNewFiles, sendsAsLink } from "./large-upload-utils";
import { useLargeUploads } from "./use-large-uploads";

/** How long a send may take, large attachments on a slow connection included, before it is given up. */
const SEND_TIMEOUT_MS = 5 * 60_000;
/** A short, stable name for what a link prefilled, to tell one link's unsent message from another's. */
function linkName(prefill: unknown): string {
	const text = JSON.stringify(prefill) ?? "";
	let hash = 5381;
	for (let index = 0; index < text.length; index++) hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0;
	return hash.toString(36);
}

/** How long the removal of a sent message's draft may hold other messages back. */
const DRAFT_REMOVAL_MS = 15_000;
/** How long Send waits for the address book before it asks without it. */
const DIRECTORY_WAIT_MS = 4000;
/** Below this much remaining time an Undo could not be pressed before delivery. */
const UNDO_MIN_OFFER_MS = 1500;

type Toast = { type: "success" | "error"; message: string } | null;

export function ComposeForm({
	mode = "page",
	draftIdToLoad,
	onClose,
	initial,
	freshReply = false,
}: {
	/** The draft to load is a reply created a moment ago: its recipients are the answered message's. */
	freshReply?: boolean;
	/** Recipients, subject and text a new message starts with, e.g. from a mailto link. */
	initial?: ComposePrefill | null;
	mode?: "page" | "popup";
	draftIdToLoad?: string | null;
	onClose?: () => void;
}) {
	const { t } = useLanguage();
	const router = useRouter();
	const { selectedMailbox, setSelectedMailbox, mailboxes } = useSelectedMailbox();
	const [draftId, setDraftId] = useState<string | null>(null);
	const [agentRevision, setAgentRevision] = useState<number | null>(null);
	const [agentReview, setAgentReview] = useState<{ approvalId: string; snapshot: ReviewSnapshot } | null>(null);
	const [to, setTo] = useState<string[]>(() => initial?.to ?? []);
	const [cc, setCc] = useState<string[]>(() => initial?.cc ?? []);
	const [bcc, setBcc] = useState<string[]>(() => initial?.bcc ?? []);
	const [showCc, setShowCc] = useState(() => !!initial?.cc.length);
	const [showBcc, setShowBcc] = useState(() => !!initial?.bcc.length);
	// Warnings waiting for the writer's answer; null while nothing is asked.
	const [sendWarnings, setSendWarnings] = useState<SendWarning[] | null>(null);
	// Who was already on the message being answered: they have seen each other's addresses.
	const seenRecipients = useRef<string[]>([]);
	// Send loses focus while the message is locked; when the lock ends with the message still here
	// (a refusal, a question), focus returns to it instead of staying on the page.
	const wasLoading = useRef(false);
	const mounted = useRef(true);
	useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
	const startedAsReply = useRef(freshReply);
	const compose = useOptionalCompose();
	const directory = useRecipientDirectory();
	const [threading, setThreading] = useState<ComposeThreading | null>(null);
	const [subject, setSubject] = useState(() => initial?.subject ?? "");
	// The body is HTML; quoted/forwarded content is kept aside and folded.
	const [html, setHtml] = useState(() => (initial?.body ? textToHtml(initial.body) : ""));
	const [quotedHtml, setQuotedHtml] = useState<string | null>(null);
	const [attachments, setAttachments] = useState<ComposeAttachment[]>([]);
	// Attachments the draft already holds server-side (a forwarded message's files).
	const [storedAttachments, setStoredAttachments] = useState<ComposeStoredAttachment[]>([]);
	const [attachmentPolicy, setAttachmentPolicy] = useState<ComposeAttachmentPolicy>({ maxMb: 25, cloudThresholdBytes: 3_000_000 });
	const [draggingFiles, setDraggingFiles] = useState(false);
	const [modalMode, setModalMode] = useState(false);
	const [minimized, setMinimized] = useState(false);
	const [toast, setToast] = useState<Toast>(null);
	const [refineActive, setRefineActive] = useState(false);
	const [draftSaveFailed, setDraftSaveFailed] = useState(false);
	// The save was refused because the sign-in ended: the connection is not what needs checking.
	const [draftSaveSignedOut, setDraftSaveSignedOut] = useState(false);
	const [draftSaving, setDraftSaving] = useState(false);
	const [draftRestored, setDraftRestored] = useState(false);
	const recipientLines = useMemo<RecipientLines>(() => ({ to, cc, bcc }), [to, cc, bcc]);
	const frameRef = useRef<HTMLFormElement | null>(null);
	useComposeViewport(frameRef, !minimized, mode);
	useComposeScrollLock(frameRef, mode === "popup" && !minimized, modalMode);
	const [loading, setLoading] = useState(false);
	/** The message itself is on its way to the server: "sending", no longer "preparing". */
	const [transfer, setTransfer] = useState(false);
	const [loadingDraft, setLoadingDraft] = useState(false);
	const [linkExpiryDays, setLinkExpiryDays] = useState<number>(DEFAULT_LINK_EXPIRY);
	// Files over the upload threshold go into the draft at once; they need its id, so the draft is saved first.
	const largeUploads = useLargeUploads(waitForDraftId);
	const uploadCount = largeUploads.uploads.length;
	// The expiry choice is offered when a file is sure to go as a link (see sendsAsLink for what is not known here).
	const showLinkExpiry = sendsAsLink({ uploads: largeUploads.uploads, stored: storedAttachments }, attachmentPolicy);
	const uploadingFile = largeUploads.uploads.find((upload) => upload.state === "uploading")?.file.name ?? null;
	const failedUpload = largeUploads.uploads.find((upload) => upload.state === "failed")?.file.name ?? null;
	// Told to the provider, so a mail link or an undone send does not replace a message being written.
	// A draft still loading counts: what it holds is not known yet. So does a picture pasted into an empty body.
	const holdsMessage = useMemo(() => loadingDraft || to.length + cc.length + bcc.length + attachments.length + storedAttachments.length + uploadCount > 0 || !!subject.trim() || !!quotedHtml || hasAuthoredPicture(html) || !!authoredPlainText(html).trim(), [attachments.length, bcc.length, cc.length, html, loadingDraft, quotedHtml, storedAttachments.length, subject, to.length, uploadCount]);
	const reportOccupied = compose?.reportOccupied;
	useEffect(() => {
		reportOccupied?.(mode, holdsMessage);
		return () => reportOccupied?.(mode, false);
	}, [holdsMessage, mode, reportOccupied]);
	const [deletingDraft, setDeletingDraft] = useState(false);
	const [scheduledAt, setScheduledAt] = useState<Date | null>(null);
	const [loadedDraftMailboxId, setLoadedDraftMailboxId] = useState<string | null>(null);
	const [loadedDraftFrom, setLoadedDraftFrom] = useState<string | null>(null);
	const [selectedFrom, setSelectedFrom] = useState("");
	const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const draftGeneration = useRef(0);
	const saveChain = useRef<Promise<void>>(Promise.resolve());
	const savedDraftId = useRef<string | null>(null);
	const creationStarted = useRef(false);
	const draftRequestId = useRef<string | null>(null);
	const journalKey = useRef<string | null>(null);
	const recoveryLoaded = useRef(false);
	const dirtyDraft = useRef(false);
	const flushSave = useRef<(() => void) | null>(null);
	useEffect(() => {
		const warn = (event: BeforeUnloadEvent) => { if (dirtyDraft.current) { event.preventDefault(); event.returnValue = ""; } };
		window.addEventListener("beforeunload", warn);
		return () => { window.removeEventListener("beforeunload", warn); if (dirtyDraft.current) flushSave.current?.(); };
	}, []);
	const attachmentInput = useRef<HTMLInputElement | null>(null);
	const fileDragDepth = useRef(0);
	const previousSignature = useRef("");

	useEffect(() => {
		if (!selectedMailbox && mailboxes.length === 1) setSelectedMailbox(mailboxes[0]);
	}, [mailboxes, selectedMailbox, setSelectedMailbox]);

	useEffect(() => {
		let active = true;
		void authFetch("/api/attachment-policy", { cache: "no-store" }).then(async (response) => {
			if (response.ok && active) setAttachmentPolicy((await response.json()) as ComposeAttachmentPolicy);
		}).catch(() => {});
		return () => { active = false; };
	}, []);

	const senderAddresses = useMemo(() => {
		if (!selectedMailbox) return [];
		return selectedMailbox.senderAddresses?.length
			? selectedMailbox.senderAddresses
			: [`${selectedMailbox.localPart}@${selectedMailbox.hostname}`];
	}, [selectedMailbox]);
	const senderOptions = useMemo(
		() => mailboxes.flatMap((mailbox) => {
			const addresses = mailbox.senderAddresses?.length
				? mailbox.senderAddresses
				: [`${mailbox.localPart}@${mailbox.hostname}`];
			return addresses.map((address) => ({ mailbox, address }));
		}),
		[mailboxes],
	);
	const fromAddr = selectedMailbox && selectedFrom
		? formatEmailAddress(selectedFrom, selectedMailbox.displayName)
		: "";

	useEffect(() => {
		if (!senderAddresses.length) {
			// eslint-disable-next-line react-hooks/set-state-in-effect -- Reconcile editable composer state with asynchronously loaded sender identities or draft data.
			setSelectedFrom("");
			return;
		}
		if (!senderAddresses.includes(selectedFrom)) setSelectedFrom(senderAddresses[0]);
	}, [selectedFrom, senderAddresses]);

	// Confirmations fade; errors stay until dismissed or the next attempt.
	useEffect(() => {
		if (!toast || toast.type === "error") return;
		const timer = setTimeout(() => setToast(null), 3200);
		return () => clearTimeout(timer);
	}, [toast]);
	// A validation error belongs to its field and clears as soon as that field changes.
	// The full example address does not fit a phone row; phones get the short label.
	const isPhone = useIsMobile();
	const [fieldError, setFieldError] = useState<{ field: "to" | "cc" | "bcc" | "body"; message: string } | null>(null);
	// eslint-disable-next-line react-hooks/set-state-in-effect -- Editing the recipients or the body resolves the error shown for them.
	useEffect(() => { setFieldError(null); }, [to, cc, bcc, html]);

	const reportDraftLoadError = useEffectEvent((error: unknown) => {
		const message = error instanceof Error ? error.message : t("compose.error.loadDraft");
		setToast({ type: "error", message });
	});
	useEffect(() => {
		if (!draftIdToLoad) return;

		let cancelled = false;
		// eslint-disable-next-line react-hooks/set-state-in-effect -- Reconcile editable composer state with asynchronously loaded sender identities or draft data.
		setLoadingDraft(true);
		fetchDraft(draftIdToLoad)
			.then((draft) => {
				if (cancelled) return;

				savedDraftId.current = draft.id;
				setDraftId(draft.id);
				setAgentRevision(draft.agent?.revision ?? null);
				setScheduledAt(draft.agent?.scheduledAt ? new Date(draft.agent.scheduledAt) : null);
				setTo(headerToRecipients(draft.toAddr));
				const draftCc = headerToRecipients(draft.ccAddr);
				const draftBcc = headerToRecipients(draft.bccAddr);
				setCc(draftCc);
				setBcc(draftBcc);
				setShowCc(draftCc.length > 0);
				setShowBcc(draftBcc.length > 0);
				// Only the people on the answered message have seen each other; whoever was added since has not.
				seenRecipients.current = draft.inReplyTo ? replyStartRecipients(draft.id, startedAsReply.current ? [...headerToRecipients(draft.toAddr), ...draftCc] : null) : [];
				setThreading(
					draft.inReplyTo || draft.threadId
						? {
							inReplyTo: draft.inReplyTo ?? null,
							references: draft.references ?? null,
							threadId: draft.threadId ?? null,
						}
						: null,
				);
				setSubject(draft.subject ?? "");
				const stored = splitQuotedHtml(draft.htmlBody || textToHtml(draft.textBody));
				setHtml(stored.body);
				setQuotedHtml(stored.quoted);
				setStoredAttachments(draft.attachments?.filter((item) => item.disposition === "attachment") ?? []);
				setLoadedDraftMailboxId(draft.mailboxId);
				setLoadedDraftFrom(getEmailAddress(draft.fromAddr).toLowerCase());
			})
			.catch((err) => {
				if (cancelled) return;
				reportDraftLoadError(err);
			})
			.finally(() => {
				if (!cancelled) setLoadingDraft(false);
			});

		return () => {
			cancelled = true;
		};
	}, [draftIdToLoad]);

	useEffect(() => {
		if (!loadedDraftMailboxId) return;
		if (selectedMailbox?.id === loadedDraftMailboxId) return;

		const draftMailbox = mailboxes.find((mailbox) => mailbox.id === loadedDraftMailboxId);
		if (draftMailbox) setSelectedMailbox(draftMailbox);
	}, [loadedDraftMailboxId, mailboxes, selectedMailbox?.id, setSelectedMailbox]);

	useEffect(() => {
		if (!loadedDraftFrom || !senderAddresses.includes(loadedDraftFrom)) return;
		// eslint-disable-next-line react-hooks/set-state-in-effect -- Reconcile editable composer state with asynchronously loaded sender identities or draft data.
		setSelectedFrom(loadedDraftFrom);
	}, [loadedDraftFrom, senderAddresses]);

	useEffect(() => {
		if (loadingDraft) return;
		const nextSignature = selectedMailbox?.signature ?? "";
		setHtml((current) => applyMailboxSignatureHtml(current, previousSignature.current, nextSignature));
		previousSignature.current = nextSignature;
	}, [loadingDraft, selectedMailbox?.id, selectedMailbox?.signature]);

	useEffect(() => {
		if (!selectedMailbox || loadingDraft || deletingDraft || (draftIdToLoad && !draftId)) return;
		if (!recoveryLoaded.current) {
			recoveryLoaded.current = true;
			// A message started from a link keeps a journal of its own, named after that link: it neither
			// picks up nor overwrites an older unsent message, and the same link opened again (a reload
			// while saving failed) finds what was written instead of starting over.
			journalKey.current = recoveryKey(selectedMailbox.id, initial ? `link:${linkName(initial)}` : draftIdToLoad);
			const recovered = readRecovery(journalKey.current);
			if (recovered) {
				const mailbox = mailboxes.find(item => item.id === recovered.payload.mailboxId);
				if (!mailbox) { writeRecovery(journalKey.current, null); return; }
				if (mailbox.id !== selectedMailbox.id) setSelectedMailbox(mailbox);
				setLoadedDraftFrom(getEmailAddress(recovered.payload.from ?? "").toLowerCase());
				setDraftRestored(true);
				draftRequestId.current = recovered.requestId;
				savedDraftId.current = recovered.draftId;
				setDraftId(recovered.draftId);
				setTo(headerToRecipients(recovered.payload.to)); setCc(headerToRecipients(recovered.payload.cc)); setBcc(headerToRecipients(recovered.payload.bcc));
				setShowCc(!!recovered.payload.cc); setShowBcc(!!recovered.payload.bcc);
				setSubject(recovered.payload.subject ?? "");
				const body = splitQuotedHtml(recovered.payload.html ?? ""); setHtml(body.body); setQuotedHtml(body.quoted);
				setThreading({ inReplyTo: recovered.payload.inReplyTo ?? null, references: recovered.payload.references ?? null, threadId: recovered.payload.threadId ?? null });
				return;
			}
		}
		const bodyContent = htmlToPlainText(html).trim();
		// A file being uploaded is content too: its upload needs the draft.
		const hasContent = uploadCount || to.length || cc.length || bcc.length || subject.trim() || quotedHtml || (bodyContent && bodyContent !== (selectedMailbox.signature?.trim() ?? ""));
		if (!fromAddr) return;
		if (!hasContent && !savedDraftId.current && !creationStarted.current) { dirtyDraft.current = false; setDraftSaving(false); writeRecovery(journalKey.current, null); return; }
		draftRequestId.current ??= crypto.randomUUID();
		const requestId = draftRequestId.current;
		const payload: DraftPayload = { mailboxId: selectedMailbox.id, from: fromAddr, to: recipientsToHeader(to), cc: recipientsToHeader(cc), bcc: recipientsToHeader(bcc), subject,
			html: joinQuotedHtml(html, quotedHtml), text: htmlToPlainText(joinQuotedHtml(html, quotedHtml)),
			inReplyTo: threading?.inReplyTo ?? null, references: threading?.references ?? null, threadId: threading?.threadId ?? null, requestId };
		const generation = draftGeneration.current;
		const session = getClientSessionToken();
		const journal = { payload, draftId: savedDraftId.current, requestId, savedAt: Date.now() };
		dirtyDraft.current = true; setDraftSaving(true);
		writeRecovery(journalKey.current, journal);
		let queued = false;
		const save = () => {
			if (queued) return;
			queued = true;
			saveChain.current = saveChain.current.then(async () => {
				if (generation !== draftGeneration.current || session !== getClientSessionToken()) return;
				const id = savedDraftId.current;
				if (!id) creationStarted.current = true;
				try {
					const res = await authFetch(id ? `/api/drafts/${id}` : "/api/drafts", { method: id ? "PATCH" : "POST", redirectOnUnauthorized: false, signal: AbortSignal.timeout(15000),
						headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
					const data = await res.json().catch(() => ({})) as { draft?: { id: string; reused?: boolean } };
					setDraftSaveSignedOut(res.status === 401);
					if (!res.ok || !data.draft?.id) throw new Error("Draft save failed");
					if (session !== getClientSessionToken()) return;
					if (data.draft.reused) {
						const updated = await authFetch(`/api/drafts/${data.draft.id}`, { method: "PATCH", redirectOnUnauthorized: false, signal: AbortSignal.timeout(15000), headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
						setDraftSaveSignedOut(updated.status === 401);
						if (!updated.ok) throw new Error("Draft save failed");
					}
					if (generation !== draftGeneration.current) { void authFetch(`/api/drafts/${data.draft.id}`, { method: "DELETE" }).catch(() => {}); return; }
					savedDraftId.current = data.draft.id; setDraftId(data.draft.id); setDraftSaveFailed(false);
					if (flushSave.current === save) { dirtyDraft.current = false; setDraftSaving(false); writeRecovery(journalKey.current, null); }
					else { const latest = readRecovery(journalKey.current); if (latest) writeRecovery(journalKey.current, { ...latest, draftId: data.draft.id }); }
				} catch { queued = false; if (generation === draftGeneration.current) { setDraftSaveFailed(true); setDraftSaving(false); } }
			});
		};
		flushSave.current = save;
		saveTimer.current = setTimeout(save, 900);
		return () => { if (saveTimer.current) clearTimeout(saveTimer.current); };
		// Recovery reads mailbox choices once; only sender identity/signature and draft content restart autosave.
		// Do not reset this debounce for mailbox counts/avatar refreshes or for the draft ID returned by its own save.
		// eslint-disable-next-line react-hooks/exhaustive-deps -- The explicit mailbox fields below define the save snapshot; recovery-only state and save-result state are intentionally non-reactive.
	}, [bcc, cc, fromAddr, html, loadingDraft, quotedHtml, selectedMailbox?.id, selectedMailbox?.signature, subject, threading, to, draftIdToLoad, deletingDraft, uploadCount]);

	useEffect(() => {
		if (wasLoading.current && !loading && (!document.activeElement || document.activeElement === document.body)) {
			frameRef.current?.querySelector<HTMLElement>('button[type="submit"]:not([disabled])')?.focus();
		}
		wasLoading.current = loading;
	}, [loading]);

	/**
	 * The draft's id for an upload. Autosave creates the draft (an added upload counts as content), so this
	 * starts the pending save at once and waits for it instead of creating a second draft.
	 */
	async function waitForDraftId(): Promise<string> {
		for (let attempt = 0; attempt < 100; attempt++) {
			if (savedDraftId.current) return savedDraftId.current;
			if (!mounted.current) throw new Error("Composer closed");
			const save = flushSave.current;
			if (save) {
				if (saveTimer.current) clearTimeout(saveTimer.current);
				save();
				await saveChain.current;
				if (savedDraftId.current) return savedDraftId.current;
				// The save ran and failed; a newer one would have replaced it.
				if (flushSave.current === save) throw new Error("Draft save failed");
			}
			// Autosave has not picked up the new file yet.
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		throw new Error("Draft save failed");
	}

	function onSubmit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		void send();
	}

	/** The warnings for these recipients, measured against who the writer usually writes to. */
	function warningsFor(recipients: RecipientLines, book: readonly RecipientCandidate[] = directory): SendWarning[] {
		return getSendWarnings({
			...recipients,
			facts: {
				// Only people the writer wrote to or keeps as contacts; a first mail from a lookalike must not make it known.
				known: book.filter(isKnownCorrespondent).map((candidate) => candidate.email),
				own: senderOptions.map((option) => option.address),
				organisationDomains: mailboxes.map((mailbox) => mailbox.hostname),
			},
			seen: seenRecipients.current,
			// A reply's subject is the other side's wording ("Re: Rechnung im Anhang"); only a new message's is the writer's.
			bodyText: threading || quotedHtml ? authoredPlainText(html) : `${subject}\n${authoredPlainText(html)}`,
			// A file that did not make it up, or is being removed, goes with nothing.
			hasAttachments: attachments.length + storedAttachments.length + largeUploads.uploads.filter((upload) => upload.state === "uploading" || upload.state === "done").length > 0,
		});
	}

	/** Why a step of "review and send" failed: a lost sign-in and a too large upload in the writer's language. */
	function reviewFailure(response: Response, said: string | null | undefined, fallback: "compose.error.draftAttachments" | "compose.error.saveForReview" | "compose.error.createReview"): string {
		if (response.status === 401) return t("compose.error.sendSignedOut");
		if (response.status === 413) return composeSendError(null, t, { status: 413, rayId: response.headers.get("cf-ray") });
		return said || t(fallback);
	}

	async function send(options: { confirmed?: boolean; recipients?: RecipientLines } = {}) {
		if (refineActive || loading || largeUploads.busy || largeUploads.failed) return;
		setToast(null);
		const { to, cc, bcc } = options.recipients ?? recipientLines;
		const reject = (field: "to" | "cc" | "bcc" | "body", message: string) => {
			setFieldError({ field, message });
			document.getElementById(field === "body" ? `${mode}-text` : `${mode}-${field}`)?.focus();
		};
		if (to.length === 0) return reject("to", t("compose.error.noRecipient"));
		for (const [field, entries] of [["to", to], ["cc", cc], ["bcc", bcc]] as const) {
			const invalid = entries.find((entry) => !isValidRecipient(entry));
			if (invalid) return reject(field, t("compose.error.invalidAddress", { address: invalid }));
		}
		if (!hasMeaningfulHtml(html) && !quotedHtml) return reject("body", t("compose.error.emptyBody"));
		if (!options.confirmed) {
			// The check needs the address book. On a slow connection Send waits a moment for it rather than
			// skipping the comparison; if it cannot be read at all, the writer is told and decides.
			setLoading(true);
			const answer = await Promise.race([loadRecipientDirectoryAnswer(), new Promise<null>((resolve) => setTimeout(() => resolve(null), DIRECTORY_WAIT_MS))]);
			// A composer closed meanwhile sends nothing, and says so: Send had been pressed.
			if (!mounted.current) { announceFailure("compose.error.closedSend", t("compose.error.closedBeforeSend")); return; }
			setLoading(false);
			// Too slow or unreadable now: the address book read earlier still compares. Only with none at
			// hand is the writer told that nothing was compared.
			const book = answer?.ok ? answer.directory : knownRecipientDirectory();
			const warnings = warningsFor({ to, cc, bcc }, book ?? []);
			if (!book) warnings.push({ kind: "unchecked" });
			if (warnings.length > 0) { setSendWarnings(warnings); return; }
		}
		setSendWarnings(null);
		// An undo window is offered where its "Undo" can be shown, and not for a time the writer picked.
		const undoSeconds = compose && !scheduledAt ? readUndoSendSeconds() : 0;
		setLoading(true);
		const fullHtml = joinQuotedHtml(html, quotedHtml);
		if (saveTimer.current) clearTimeout(saveTimer.current);
		if (dirtyDraft.current) flushSave.current?.();
		await saveChain.current;
		// Closed while the draft was being saved: a message whose window is gone is not sent.
		if (!mounted.current) { announceFailure("compose.error.closedSend", t("compose.error.closedBeforeSend")); return; }
		const currentDraftId = savedDraftId.current ?? draftId;
		if (currentDraftId && agentRevision !== null) {
			try {
				if (saveTimer.current) clearTimeout(saveTimer.current);
				if (attachments.length > 0) {
					const form = new FormData();
					for (const attachment of attachments) form.append("attachments", attachment.file);
					const uploaded = await authFetch(`/api/drafts/${currentDraftId}/attachments`, { method: "POST", body: form, redirectOnUnauthorized: false });
					const result = await uploaded.json().catch(() => null) as { attachments?: ComposeStoredAttachment[]; error?: string } | null;
					if (!uploaded.ok) throw new Error(reviewFailure(uploaded, result?.error, "compose.error.draftAttachments"));
					setStoredAttachments((current) => [...current, ...(result?.attachments ?? [])]);
					setAttachments([]);
				}
				const updated = await authFetch(`/api/drafts/${currentDraftId}`, { method: "PATCH", redirectOnUnauthorized: false, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mailboxId: selectedMailbox?.id, from: fromAddr, to: recipientsToHeader(to), cc: recipientsToHeader(cc), bcc: recipientsToHeader(bcc), subject, html: fullHtml, text: htmlToPlainText(fullHtml), inReplyTo: threading?.inReplyTo ?? null, references: threading?.references ?? null, threadId: threading?.threadId ?? null, scheduledAt: scheduledAt?.toISOString() ?? null }) });
				if (!updated.ok) throw new Error(reviewFailure(updated, null, "compose.error.saveForReview"));
				const current = await fetchDraft(currentDraftId, { redirectOnUnauthorized: false }).catch((cause: unknown) => {
					const status = (cause as { status?: unknown } | null)?.status;
					throw new Error(status === 401 ? t("compose.error.sendSignedOut") : t("compose.error.saveForReview"));
				});
				if (!current.agent) throw new Error(t("compose.error.aiMetadata"));
				setAgentRevision(current.agent.revision);
				const response = await authFetch("/api/agent/approvals", { method: "POST", redirectOnUnauthorized: false, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ draftId: currentDraftId, expectedRevision: current.agent.revision }) });
				const result = await response.json().catch(() => null) as { approvalId?: string; snapshot?: ReviewSnapshot; error?: string } | null;
				if (!response.ok || !result?.approvalId || !result.snapshot) throw new Error(reviewFailure(response, result?.error, "compose.error.createReview"));
				setAgentReview({ approvalId: result.approvalId, snapshot: result.snapshot });
			} catch (cause) { setToast({ type: "error", message: cause instanceof Error ? cause.message : t("compose.error.reviewDraft") }); }
			finally { setLoading(false); }
			return;
		}
		// The outcome is said where the writer is: in this window, or, when it was closed meanwhile,
		// in the application's own notice, so a refusal is never lost with the window.
		const say = (type: "success" | "error", message: string, closed?: TranslationKey) => {
			if (mounted.current) setToast({ type, message });
			// Somebody else is signed in by now: what happened to the earlier reader's message is not theirs to read.
			else if (getClientSessionToken() !== sendingSession) return;
			else if (type === "error") announceFailure("compose.error.closedSend", message);
			else announceStatus(closed!);
		};
		const sendingSession = getClientSessionToken();
		// Said for where the writer is: a window that was closed is not "still open here".
		const closed = () => !mounted.current;
		compose?.setSending(true);
		setTransfer(true);
		// The lock on other messages ends with the send, or, once it went out, with its draft's removal.
		let release = true;
		try {
			const res = await authFetch("/api/send", {
				method: "POST",
				// An expired sign-in is said here, with the message and its files still open: leaving for the
				// login page would throw them away.
				redirectOnUnauthorized: false,
				// A send that never answers ends, so the window is not held for good; the outcome is then open.
				signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
				body: buildSendFormData({
					attachments,
					from: fromAddr,
					to: recipientsToHeader(to),
					cc: recipientsToHeader(cc),
					bcc: recipientsToHeader(bcc),
					subject,
					text: htmlToPlainText(fullHtml),
					html: fullHtml,
					mailboxId: selectedMailbox?.id,
					threading: threading ?? undefined,
					draftId: currentDraftId,
					scheduledAt,
					undoSeconds,
					linkExpiryDays: showLinkExpiry ? linkExpiryDays : undefined,
				}),
			});
			const data = (await res.json().catch(() => null)) as { messageId?: string; scheduled?: boolean; undoUntil?: string; undoRemainingMs?: number; error?: unknown; code?: string; filename?: string } | null;

			if (!res.ok) {
				say("error", composeSendError(data, t, { status: res.status, rayId: res.headers.get("cf-ray"), closed: closed() }));
				return;
			}
			// Only an answer that names the message is a send. Anything else that came back as a success
			// (a cut-off body, a page from something in between) leaves the outcome open and the message here.
			if (!data || typeof data.messageId !== "string" || !data.messageId) {
				say("error", composeSendError(null, t, { status: res.status, rayId: res.headers.get("cf-ray"), closed: closed() }));
				return;
			}

			if (saveTimer.current) clearTimeout(saveTimer.current);
			draftGeneration.current += 1;
			flushSave.current = null; dirtyDraft.current = false; writeRecovery(journalKey.current, null); draftRequestId.current = null; savedDraftId.current = null; creationStarted.current = false;
			setDraftSaveFailed(false);
			if (currentDraftId) {
				forgetReplyStartRecipients(currentDraftId);
				// The server removed the draft with the send; this covers one that could not. Until it is
				// settled the draft is not opened again, so it cannot be sent a second time.
				release = false;
				void authFetch(`/api/drafts/${currentDraftId}`, { method: "DELETE", redirectOnUnauthorized: false, signal: AbortSignal.timeout(DRAFT_REMOVAL_MS) }).catch(() => {}).finally(() => {
					compose?.setSending(false, currentDraftId);
					window.dispatchEvent(new Event("mailflare:messages-changed"));
				});
			}
			setDraftId(null);
			setTo([]);
			setCc([]);
			setBcc([]);
			setShowCc(false);
			setShowBcc(false);
			setThreading(null);
			setStoredAttachments([]);
			setSubject("");
			setHtml(applyMailboxSignatureHtml("", "", selectedMailbox?.signature));
			setQuotedHtml(null);
			setAttachments([]);
			largeUploads.clear();
			setLinkExpiryDays(DEFAULT_LINK_EXPIRY);
			setScheduledAt(null);
			seenRecipients.current = [];
			invalidateRecipientDirectory();
			// The server says how long it still holds the message, on its own clock: uploading large files
			// used part of the window, and this device's clock may be wrong. Without a window the message is out.
			const undoMs = data.undoUntil && data.messageId && undoSeconds > 0
				? Math.min(undoSeconds * 1000, Math.max(0, typeof data.undoRemainingMs === "number" ? data.undoRemainingMs : undoSeconds * 1000))
				: 0;
			if (compose && data.messageId && undoMs > UNDO_MIN_OFFER_MS) compose.offerUndoSend(data.messageId, undoMs, getEmailAddress(to[0] ?? ""), subject.trim());
			// A message held only for an undo window that is as good as over is on its way, not "scheduled".
			else say("success", data.scheduled && !data.undoUntil ? t("compose.scheduled") : t("compose.sent"), data.scheduled && !data.undoUntil ? "compose.scheduled" : "compose.sent");
			window.dispatchEvent(new Event("mailflare:messages-changed"));
		} catch (cause) {
			// A failed fetch is a lost connection, said in the interface language; anything else keeps its own words.
			const timedOut = cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
			const detail = timedOut ? t("compose.error.sendNoAnswer") : cause instanceof Error && !(cause instanceof TypeError) ? cause.message.trim() : "";
			say("error", composeSendError(null, t, { network: true, detail, closed: closed() }));
		} finally {
			if (release) compose?.setSending(false);
			setTransfer(false);
			setLoading(false);
		}
	}

	function applyRecipientLines(next: RecipientLines) {
		setTo(next.to);
		setCc(next.cc);
		setBcc(next.bcc);
	}

	/**
	 * Outsiders leave To and Cc for Bcc; a message needs someone in To, so the writer stands there if nobody is left.
	 * That answers the one question about who sees whom. Anything else that was asked is asked again.
	 */
	function moveOutsidersToBccAndSend() {
		const outsiders = sendWarnings?.flatMap((warning) => (warning.kind === "outsiders" ? warning.addresses : [])) ?? [];
		const moved = moveRecipientsToBcc(recipientLines, outsiders);
		const next = moved.to.length === 0 && selectedFrom ? { ...moved, to: [fromAddr || selectedFrom] } : moved;
		applyRecipientLines(next);
		setShowBcc(true);
		void send({ recipients: next });
	}

	async function deleteDraftAndClose() {
		if (saveTimer.current) clearTimeout(saveTimer.current);
		setDeletingDraft(true);
		await saveChain.current;
		const id = savedDraftId.current ?? draftId;
		try {
			if (id) {
				const res = await authFetch(`/api/drafts/${id}`, { method: "DELETE", redirectOnUnauthorized: false, signal: AbortSignal.timeout(15000) });
				// Not there any more (sent meanwhile, removed elsewhere) is what was asked for.
				if (!res.ok && res.status !== 404) throw new Error("Draft deletion failed");
			}
		} catch {
			setDeletingDraft(false);
			setToast({ type: "error", message: t("compose.error.deleteDraft") });
			return;
		}
		draftGeneration.current += 1;
		flushSave.current = null; dirtyDraft.current = false; writeRecovery(journalKey.current, null); draftRequestId.current = null; savedDraftId.current = null; creationStarted.current = false;

		setDraftId(null);
		setTo([]);
		setCc([]);
		setBcc([]);
		setShowCc(false);
		setShowBcc(false);
		setThreading(null);
		setStoredAttachments([]);
		setSubject("");
		setHtml(applyMailboxSignatureHtml("", "", selectedMailbox?.signature));
		setQuotedHtml(null);
		setAttachments([]);
		// The server discarded the draft's pending uploads with it; the ones running here stop.
		largeUploads.clear();
		setLinkExpiryDays(DEFAULT_LINK_EXPIRY);
		setScheduledAt(null);
		window.dispatchEvent(new Event("mailflare:messages-changed"));

		if (onClose) {
			onClose();
			return;
		}
		setDeletingDraft(false);
		router.push("/inbox");
	}

	async function removeStoredAttachment(attachmentId: string) {
		if (!draftId) return;
		const res = await authFetch(`/api/drafts/${draftId}/attachments/${attachmentId}`, { method: "DELETE" });
		if (!res.ok) {
			setToast({ type: "error", message: t("compose.error.removeAttachment") });
			return;
		}
		setStoredAttachments((current) => current.filter((item) => item.id !== attachmentId));
	}

	function addAttachments(files: FileList | null) {
		if (!files) return;
		const plan = planNewFiles(Array.from(files), { attachments: attachments.map((attachment) => attachment.file), stored: storedAttachments }, attachmentPolicy);
		if (attachmentInput.current) attachmentInput.current.value = "";
		if (!plan.ok) {
			setToast({ type: "error", message: t(plan.error.key, plan.error.vars) });
			return;
		}
		setAttachments((current) => [
			...current,
			...plan.classic.map((file) => ({ id: crypto.randomUUID(), file })),
		]);
		for (const file of plan.large) largeUploads.start(file);
	}

	async function removeUpload(id: string) {
		if (!(await largeUploads.cancel(id))) setToast({ type: "error", message: t("compose.error.removeAttachment") });
	}

	function onFileDragEnter(event: DragEvent<HTMLFormElement>) {
		if (!event.dataTransfer.types.includes("Files")) return;
		fileDragDepth.current += 1;
		if (!loading && !loadingDraft) setDraggingFiles(true);
	}

	function onFileDragOver(event: DragEvent<HTMLFormElement>) {
		if (!event.dataTransfer.types.includes("Files")) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = loading || loadingDraft ? "none" : "copy";
	}

	function onFileDragLeave(event: DragEvent<HTMLFormElement>) {
		if (!event.dataTransfer.types.includes("Files")) return;
		fileDragDepth.current = Math.max(0, fileDragDepth.current - 1);
		if (fileDragDepth.current === 0) setDraggingFiles(false);
	}

	function onFileDrop(event: DragEvent<HTMLFormElement>) {
		if (!event.dataTransfer.types.includes("Files")) return;
		event.preventDefault();
		fileDragDepth.current = 0;
		setDraggingFiles(false);
		if (!loading && !loadingDraft) addAttachments(event.dataTransfer.files);
	}

	function selectSender(value: string) {
		const option = senderOptions.find((item) => `${item.mailbox.id}|${item.address}` === value);
		if (!option) return;
		setSelectedFrom(option.address);
		if (selectedMailbox?.id !== option.mailbox.id) setSelectedMailbox(option.mailbox);
	}

	const attachmentContent = (attachments.length > 0 || storedAttachments.length > 0 || uploadCount > 0) && (
		<div>
		<div className="flex min-w-0 flex-nowrap gap-2 overflow-x-auto overflow-y-hidden px-3 py-2">
			{storedAttachments.map((attachment) => (
				<div
					key={attachment.id}
					className="flex max-w-full shrink-0 items-center gap-2 rounded-lg bg-neutral-100 px-2 py-1 text-xs"
					title={t(attachment.linked ? "compose.linkedFromOriginal" : "compose.carriedOver")}
					data-linked={attachment.linked ? "" : undefined}
				>
					{attachment.linked ? <Link2 className="h-4 w-4 shrink-0 text-blue-600" aria-hidden="true" /> : <FileText className="h-4 w-4 shrink-0 text-neutral-500" />}
					<span className="max-w-48 truncate">{attachment.filename}</span>
					<span className="text-xs text-neutral-400">{formatAttachmentSize(attachment.size)}</span>
					<button
						type="button"
						onClick={() => void removeStoredAttachment(attachment.id)}
						className="rounded-full p-1 text-neutral-400 hover:bg-neutral-200 hover:text-neutral-700"
					>
						<X className="h-3.5 w-3.5" />
						<span className="sr-only">{t("compose.removeAttachment")}</span>
					</button>
				</div>
			))}
			{largeUploads.uploads.map((upload) => (
				<div
					key={upload.id}
					className={cn("flex max-w-full shrink-0 items-center gap-2 rounded-lg bg-neutral-100 px-2 py-1 text-xs", upload.state === "failed" && "bg-red-50 text-red-700")}
					data-large-upload={upload.state}
					title={upload.state === "failed" ? upload.error : undefined}
				>
					{upload.state === "failed" ? <CircleAlert className="h-4 w-4 shrink-0" aria-hidden="true" /> : <FileText className="h-4 w-4 shrink-0 text-neutral-500" />}
					<span className="max-w-48 truncate font-medium">{upload.file.name}</span>
					{upload.state === "uploading" && (
						<>
							<span
								role="progressbar"
								aria-label={upload.file.name}
								aria-valuemin={0}
								aria-valuemax={100}
								aria-valuenow={upload.progress}
								className="h-1 w-12 shrink-0 overflow-hidden rounded-full bg-neutral-200"
							>
								<span className="block h-full bg-blue-600 transition-[width]" style={{ width: `${upload.progress}%` }} />
							</span>
							<span className="text-xs tabular-nums text-neutral-500">{t("compose.upload.progress", { percent: upload.progress })}</span>
						</>
					)}
					{upload.state === "done" && <span className="text-xs text-neutral-400">{formatAttachmentSize(upload.file.size)}</span>}
					{upload.state === "removing" && <span className="text-xs text-neutral-500">{t("compose.upload.removing")}</span>}
					{upload.state === "failed" && (
						<>
							<span className="max-w-40 truncate">{upload.error ?? t("compose.upload.failed")}</span>
							<button type="button" className="underline" onClick={() => largeUploads.retry(upload.id)}>{t("message.retry")}</button>
						</>
					)}
					{upload.state !== "removing" && (
						<button
							type="button"
							onClick={() => void removeUpload(upload.id)}
							className="rounded-full p-1 text-neutral-400 hover:bg-neutral-200 hover:text-neutral-700"
						>
							<X className="h-3.5 w-3.5" />
							<span className="sr-only">{t(upload.state === "uploading" ? "compose.upload.cancel" : "compose.removeAttachment")}</span>
						</button>
					)}
				</div>
			))}
			{attachments.map((attachment) => (
				<div
					key={attachment.id}
					className="flex max-w-full shrink-0 items-center gap-2 rounded-lg bg-neutral-100 px-2 py-1 text-xs"
				>
					<FileText className="h-4 w-4 shrink-0 text-neutral-500" />
					<span className="max-w-48 truncate font-medium">{attachment.file.name}</span>
					<span className="text-xs text-neutral-400">
						{formatAttachmentSize(attachment.file.size)}
					</span>
					<button
						type="button"
						onClick={() =>
							setAttachments((current) =>
								current.filter((item) => item.id !== attachment.id),
							)
						}
						className="rounded-full p-1 text-neutral-400 hover:bg-neutral-200 hover:text-neutral-700"
					>
						<X className="h-3.5 w-3.5" />
						<span className="sr-only">{t("compose.removeAttachment")}</span>
					</button>
				</div>
			))}
		</div>
		{uploadingFile && <p role="status" className="px-3 pb-1 text-xs text-neutral-600">{t("compose.upload.waiting", { name: uploadingFile })}</p>}
		{failedUpload && <p role="status" className="px-3 pb-1 text-xs text-red-700">{t("compose.upload.failedHold", { name: failedUpload })}</p>}
		{storedAttachments.some((attachment) => attachment.linked) && <p className="px-3 pb-1 text-xs text-neutral-500">{t("compose.linkedFromOriginal")}</p>}
		{showLinkExpiry && (
			<div className="flex items-center gap-2 px-3 pb-1 text-xs text-neutral-600">
				<label htmlFor={`${mode}-link-expiry`}>{t("compose.linkExpiry.label")}</label>
				<select
					id={`${mode}-link-expiry`}
					value={linkExpiryDays}
					onChange={(event) => setLinkExpiryDays(Number(event.target.value))}
					className="h-8 rounded-md border border-neutral-200 bg-white px-2 text-base text-neutral-800 md:h-7 md:text-xs"
				>
					{LINK_EXPIRY_OPTIONS.map((days) => <option key={days} value={days}>{t("compose.linkExpiry.days", { count: days })}</option>)}
				</select>
			</div>
		)}
		{attachmentPolicy.linksEnabled && (showLinkExpiry || [...attachments.map((item) => item.file.size), ...storedAttachments.map((item) => item.size)].some((size) => size > attachmentPolicy.cloudThresholdBytes)) && (
			<p className="px-3 pb-2 text-xs text-amber-700">{t("compose.linkNotice")}</p>
		)}
		</div>
	);

	const refineReplyContext = useMemo(() => ({
		mailboxId: loadedDraftMailboxId ?? selectedMailbox?.id,
		threadId: threading?.threadId ?? undefined,
		inReplyTo: threading?.inReplyTo ?? undefined,
		// The stored conversation is authoritative; quoted text covers imported/forwarded mail.
		quotedText: !threading?.threadId && !threading?.inReplyTo && quotedHtml ? htmlToPlainText(quotedHtml).trim() : undefined,
		subject, from: fromAddr, to: recipientsToHeader(to), cc: recipientsToHeader(cc),
	}), [loadedDraftMailboxId, selectedMailbox?.id, threading, quotedHtml, subject, fromAddr, to, cc]);

	const frameClass =
		mode === "popup"
			? minimized
				? "compose-minimized fixed bottom-0 right-4 z-40 flex h-11 md:right-8 md:h-9 w-[min(260px,calc(100vw-32px))] flex-col overflow-hidden rounded-t-2xl border border-neutral-200 bg-white shadow-2xl"
				: modalMode
				? "compose-popup fixed left-1/2 top-1/2 z-50 flex h-[86dvh] w-[min(860px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg bg-white shadow-2xl"
				: "compose-popup fixed bottom-0 right-8 z-40 flex h-[min(640px,calc(100dvh-88px))] w-[min(600px,calc(100vw-32px))] flex-col overflow-hidden rounded-t-2xl border border-neutral-200 bg-white shadow-2xl"
			: "compose-page relative flex h-full min-h-0 md:min-h-[560px] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-neutral-200 bg-white shadow-sm";

	return (
		<>
			{agentReview && <SendReview approvalId={agentReview.approvalId} snapshot={agentReview.snapshot} onClose={() => setAgentReview(null)} onSent={() => { draftGeneration.current += 1; flushSave.current = null; dirtyDraft.current = false; writeRecovery(journalKey.current, null); setAgentReview(null); if (onClose) onClose(); else router.push("/sent"); }} />}
			<SendWarningDialog warnings={sendWarnings} onCancel={() => setSendWarnings(null)} onSendAnyway={() => void send({ confirmed: true })} onMoveToBcc={moveOutsidersToBccAndSend} />
			{mode === "popup" && !minimized && <div data-compose-layer className="compose-touch-backdrop fixed inset-0 z-[39] hidden bg-white" aria-hidden="true" />}
			{mode === "popup" && modalMode && !minimized && <div data-compose-layer className="fixed inset-0 z-40 bg-neutral-950/65" aria-hidden="true" />}
			{toast && (
				<div
					role={toast.type === "error" ? "alert" : "status"}
					className={cn(
						"fixed right-4 top-6 z-[60] flex max-w-[min(34rem,calc(100vw-32px))] items-start gap-3 rounded-lg px-4 py-3 text-sm font-medium shadow-lg",
						toast.type === "success" ? "bg-green-600 text-white" : "bg-red-600 text-white",
					)}
				>
					<span className="min-w-0">{toast.message}</span>
					{toast.type === "error" && <button type="button" onClick={() => setToast(null)} aria-label={t("navigation.close")} className="compose-toast-close -my-1 -mr-2 flex shrink-0 items-center justify-center rounded p-1 hover:bg-white/15"><X aria-hidden="true" className="h-4 w-4" /></button>}
				</div>
			)}
			<form ref={frameRef} onSubmit={onSubmit} className={frameClass} role={modalMode && !minimized ? "dialog" : undefined} aria-modal={modalMode && !minimized || undefined} aria-label={modalMode && !minimized ? t("compose.dialogLabel") : undefined} onKeyDown={(event) => { if (modalMode && !minimized && event.key === "Escape") { event.preventDefault(); setModalMode(false); } }} onDragEnterCapture={minimized ? undefined : onFileDragEnter} onDragOverCapture={minimized ? undefined : onFileDragOver} onDragLeaveCapture={minimized ? undefined : onFileDragLeave} onDropCapture={minimized ? undefined : onFileDrop}>
				{draggingFiles && !minimized && (
					<div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center border-2 border-dashed border-blue-400 bg-blue-50/90 text-sm font-medium text-blue-700" aria-hidden="true">
						{t("compose.dropFiles")}
					</div>
				)}
				<div className="compose-header flex min-h-11 shrink-0 items-center justify-between bg-[#f0f4f9] px-4 text-sm font-medium text-neutral-800">
					<span className="flex min-w-0 items-center gap-2 truncate  dark:text-neutral-900">
						{threading?.inReplyTo && <Reply className="h-3.5 w-3.5 text-neutral-600" />}
						{!threading?.inReplyTo && /^fwd?:/i.test(subject) && <Forward className="h-3.5 w-3.5 text-neutral-600" />}
						{loading
							? t(transfer ? "compose.sending" : "compose.preparing")
							: loadingDraft
							? t("compose.title.loading")
							: threading?.inReplyTo
								? t("compose.title.reply")
								: /^fwd?:/i.test(subject)
									? t("compose.title.forward")
									: draftId
										? t(draftSaving ? "common.saving" : draftSaveFailed ? "compose.title.new" : "compose.title.saved")
										: t("compose.title.new")}
					</span>
					{mode === "popup" && (
						<div className="flex shrink-0 items-center gap-1 md:gap-0 text-neutral-600">
							<button type="button" onClick={() => { setMinimized((current) => !current); setDraggingFiles(false); }} aria-label={minimized ? t("compose.restore") : t("compose.minimize")} title={minimized ? t("compose.restore") : t("compose.minimize")} className="flex h-11 w-11 items-center justify-center rounded hover:bg-neutral-200/60 md:h-8 md:w-8 dark:hover:bg-neutral-200 hover:text-neutral-900">
								{minimized ? <ChevronUp className="h-4 w-4" /> : <Minus className="h-4 w-4" />}
							</button>
							<button type="button" onClick={() => { if (minimized) setMinimized(false); setModalMode((current) => !current); }} aria-label={modalMode ? t("compose.restoreFloating") : t("compose.openModal")} title={modalMode ? t("compose.restoreFloating") : t("compose.openModal")} className="hidden h-8 w-8 items-center justify-center rounded dark:hover:bg-neutral-200 hover:bg-neutral-200/60 hover:text-neutral-900 md:flex">
								{modalMode ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
							</button>
							<button type="button" onClick={() => { if (saveTimer.current) clearTimeout(saveTimer.current); if (dirtyDraft.current) flushSave.current?.(); onClose?.(); }} aria-label={t("compose.close")} className="flex h-11 w-11 items-center justify-center rounded hover:bg-neutral-200/60 md:h-8 md:w-8 dark:hover:bg-neutral-200 hover:text-neutral-900">
								<X className="h-4 w-4" />
							</button>
						</div>
					)}
				</div>
				{/* Read out while a send runs: the Send button that shows it is inside the locked part. */}
				<span role="status" className="sr-only">{loading ? t(transfer ? "compose.sending" : "compose.preparing") : ""}</span>
				{/* While a send is prepared or under way the message itself cannot be changed, so what was
				    checked is what goes out. The header stays usable: the window can be minimised or closed. */}
				<div className={cn("flex min-h-0 flex-1 flex-col", minimized && "hidden")} inert={loading} aria-busy={loading}>
				{draftRestored && <p role="status" className="px-4 py-2 text-sm">{t("compose.recoveredText")}</p>}
				{draftSaveFailed && <p role="alert" className="shrink-0 bg-red-50 px-4 py-2 text-sm text-red-700">{t(draftSaveSignedOut ? "compose.error.saveDraftSignedOut" : "compose.error.saveDraft")} <button type="button" className="underline" onClick={() => { setDraftSaving(true); flushSave.current?.(); }}>{t("message.retry")}</button></p>}
				<div className="max-h-[45%] shrink-0 overflow-y-auto overscroll-contain">
				<div className={cn(addressRowClassName, "compose-from-row")}>
					<Label htmlFor={`${mode}-from`} className={addressLabelClassName}>{t("compose.from")}</Label>
					<div className={cn(addressChipClassName, "relative max-w-[calc(100%-2.5rem)] rounded-md border-transparent bg-transparent px-0 text-neutral-600 focus-within:ring-2 focus-within:ring-blue-500", (loadingDraft || senderOptions.length === 0) && "opacity-50")}>
						<span aria-hidden="true" className="truncate">{selectedFrom || t("compose.selectMailboxFirst")}</span>
						<ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0 text-neutral-400" />
						{/* Keep the native sender picker on iOS, with a full row-height touch target. */}
						<select
							id={`${mode}-from`}
							value={selectedMailbox && selectedFrom ? `${selectedMailbox.id}|${selectedFrom}` : ""}
							onChange={(event) => selectSender(event.target.value)}
							required
							disabled={loadingDraft || senderOptions.length === 0}
							title={selectedFrom}
							className="absolute inset-x-0 top-1/2 h-11 w-full -translate-y-1/2 cursor-pointer text-base opacity-0 disabled:cursor-not-allowed md:h-9 md:text-sm"
						>
							{senderOptions.length === 0 && <option value="">{t("compose.selectMailboxFirst")}</option>}
							{senderOptions.map(({ mailbox, address }) => (
								<option key={`${mailbox.id}|${address}`} value={`${mailbox.id}|${address}`}>{address}</option>
							))}
						</select>
					</div>
				</div>
				<RecipientFields
					idPrefix={mode}
					to={to}
					cc={cc}
					bcc={bcc}
					onChange={applyRecipientLines}
					showCc={showCc}
					showBcc={showBcc}
					onShowCc={() => setShowCc(true)}
					onShowBcc={() => setShowBcc(true)}
					toPlaceholder={t(isPhone ? "compose.toPlaceholderShort" : "compose.toPlaceholder")}
					error={fieldError && fieldError.field !== "body" ? { field: fieldError.field, message: fieldError.message } : null}
					disabled={loadingDraft}
					directory={directory}
				/>
				<div className="border-b border-neutral-100 px-4 py-1">
					<Label htmlFor={`${mode}-subject`} className="sr-only">{t("compose.subject")}</Label>
					<Input
						id={`${mode}-subject`}
						value={subject}
						onChange={(event) => setSubject(event.target.value)}
						placeholder={t("compose.subject")}
						required
						disabled={loadingDraft}
						className="h-9 border-0 px-0 py-1 text-base md:h-8 md:text-sm shadow-none focus-visible:ring-0"
					/>
				</div>
				</div>
				<Label htmlFor={`${mode}-text`} className="sr-only">{t("compose.body")}</Label>
				{fieldError?.field === "body" && <p role="alert" className="px-4 pt-2 text-sm text-red-700">{fieldError.message}</p>}
				<RichTextEditor
					id={`${mode}-text`}
					mailboxId={selectedMailbox?.id}
					value={html}
					onChange={setHtml}
					onRefineActiveChange={setRefineActive}
					quotedHtml={quotedHtml}
					replyContext={refineReplyContext}
					disabled={loadingDraft}
					placeholder={t("compose.bodyPlaceholder")}
					footerContent={attachmentContent}
					toolbarStart={
						<>
							<div className="flex items-center">
								<Button
									type="submit"
									size="sm"
									disabled={loading || loadingDraft || refineActive || !fromAddr || largeUploads.busy || largeUploads.failed}
									className="h-11 rounded-l-full rounded-r-none px-3 text-sm md:h-9 md:px-4"
								>
									{loading ? t(transfer ? "compose.sending" : "compose.preparing") : scheduledAt ? t("compose.schedule") : agentRevision !== null ? t("compose.reviewSend") : t("compose.send")}
								</Button>
								<ScheduleSendMenu
									disabled={loading || loadingDraft || refineActive || !fromAddr}
									value={scheduledAt}
									onChange={setScheduledAt}
									mailboxId={selectedMailbox?.id}
									from={fromAddr}
									onApplyTemplate={({ title, html: templateHtml }) => {
										setSubject((current) => current.trim() ? current : title);
										setHtml((current) => (hasMeaningfulHtml(current) ? `${current}${templateHtml}` : templateHtml));
									}}
								/>
							</div>
						</>
					}
					toolbarAttachment={
						<>
							<Input
								ref={attachmentInput}
								type="file"
								multiple
								className="hidden"
								onChange={(event) => addAttachments(event.target.files)}
							/>
							<Tooltip label={t("compose.attachTooltip", { max: attachmentPolicy.maxMb })}>
								<button
									type="button"
									aria-label={t("compose.attachFiles")}
									onClick={() => attachmentInput.current?.click()}
									disabled={loading || loadingDraft}
									className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-neutral-600 hover:bg-neutral-100 md:h-9 md:w-9 hover:text-neutral-900 disabled:pointer-events-none disabled:opacity-50"
								>
									<Paperclip className="h-4 w-4" />
								</button>
							</Tooltip>
						</>}
     toolbarEnd={<>
							<span className="flex-1" />
							<Tooltip label={t("compose.deleteDraft")}>
								<button
									type="button"
									aria-label={t("compose.deleteDraft")}
									onClick={() => void deleteDraftAndClose()}
									disabled={loading || loadingDraft || deletingDraft}
									className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-neutral-600 hover:bg-red-50 md:h-9 md:w-9 hover:text-red-600 disabled:pointer-events-none disabled:opacity-50"
								>
									<Trash2 className="h-4 w-4" />
								</button>
							</Tooltip>
						</>
					}
				/>
				</div>
			</form>
		</>
	);
}
