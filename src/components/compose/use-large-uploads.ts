"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { authFetch, getAuthHeaders } from "@/lib/auth/client";
import type { ComposeStoredAttachment, LargeUpload } from "./types";
import { fetchDraft } from "./utils";
import { nextParts, PART_RETRIES, partRange, planParts, retryDelay, uploadedBytes, uploadFingerprint } from "./large-upload-utils";

type Run = {
	controller: AbortController;
	draftId?: string;
	uploadId?: string;
	/** Resolves with the server's upload id once the start request has answered (null when it created none). */
	started: Promise<string | null>;
	/** The file is on the draft: nothing pending is left on the server. */
	done?: boolean;
	/** What the attempt before a retry left on the server, discarded if this attempt never names its own. */
	previous?: { draftId?: string; uploadId?: string };
};
type StartAnswer = { id?: string; partSize?: number; parts?: number; uploaded?: number[]; attachment?: ComposeStoredAttachment; error?: string; code?: string };

class UploadError extends Error {}

function cancelled(): DOMException {
	return new DOMException("Upload cancelled", "AbortError");
}

/** Takes a file off the draft. True once it is gone, also when it was gone already. */
async function removeDraftAttachment(draftId: string, attachmentId: string, keepalive = false): Promise<boolean> {
	const response = await authFetch(`/api/drafts/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(attachmentId)}`, { method: "DELETE", keepalive, redirectOnUnauthorized: false });
	return response.ok || response.status === 404;
}

/**
 * Discards an upload on the server. An upload that already became an attachment (its complete went through
 * meanwhile) answers 404; the attachment, which has the upload's id, is then taken off the draft instead.
 * `keepalive` lets the request outlive a composer that is closing. True once nothing of it is left.
 */
async function discardServerUpload(draftId: string, uploadId: string, keepalive = false): Promise<boolean> {
	const response = await authFetch(`/api/drafts/${encodeURIComponent(draftId)}/uploads/${encodeURIComponent(uploadId)}`, { method: "DELETE", keepalive, redirectOnUnauthorized: false });
	if (response.ok) return true;
	return response.status === 404 && await removeDraftAttachment(draftId, uploadId, keepalive);
}

/**
 * Discards what a run left on the server, waiting for its start request if that has not answered yet; a retry
 * that never named an upload of its own discards the one its earlier attempt left. Resolves true once nothing
 * of it is left on the server, false when the server could not be told.
 */
async function discardRun(run: Run, keepalive = false): Promise<boolean> {
	if (run.done) return true;
	try {
		const uploadId = (await run.started) ?? run.previous?.uploadId;
		const draftId = run.draftId ?? run.previous?.draftId;
		return !uploadId || !draftId || await discardServerUpload(draftId, uploadId, keepalive);
	} catch {
		return false;
	}
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) { reject(cancelled()); return; }
		const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
		const stop = () => { clearTimeout(timer); reject(cancelled()); };
		signal.addEventListener("abort", stop, { once: true });
	});
}

// XMLHttpRequest rather than fetch, because only it reports upload progress. Without a computable length
// progress moves once per part.
function putPart(url: string, chunk: Blob, signal: AbortSignal, onBytes: (loaded: number) => void): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) { reject(cancelled()); return; }
		const request = new XMLHttpRequest();
		const abort = () => request.abort();
		signal.addEventListener("abort", abort, { once: true });
		const settle = () => signal.removeEventListener("abort", abort);
		request.open("PUT", url);
		getAuthHeaders({ "Content-Type": "application/octet-stream" }).forEach((value, name) => request.setRequestHeader(name, value));
		request.upload.onprogress = (event) => { if (event.lengthComputable) onBytes(event.loaded); };
		request.onload = () => {
			settle();
			if (request.status >= 200 && request.status < 300) resolve();
			else reject(Object.assign(new Error(`Part upload failed (${request.status})`), { status: request.status }));
		};
		request.onerror = () => { settle(); reject(new Error("Part upload failed: network error")); };
		request.onabort = () => { settle(); reject(cancelled()); };
		request.send(chunk);
	});
}

/**
 * Uploads files over the threshold into the draft as soon as they are added: start, raw PUT parts one at a
 * time, complete. `draftIdProvider` resolves the draft's id, creating the draft if there is none yet.
 * Closing the composer stops the uploads here; what the server holds stays resumable until the nightly
 * cleanup, and picking the same file again continues it.
 */
export function useLargeUploads(draftIdProvider: () => Promise<string>) {
	const { t } = useLanguage();
	const [uploads, setUploads] = useState<LargeUpload[]>([]);
	const runs = useRef(new Map<string, Run>());
	/** Removals under way, by chip: a second click gets the first one's answer and sends nothing. */
	const removals = useRef(new Map<string, Promise<boolean>>());
	const mounted = useRef(true);
	const provider = useRef(draftIdProvider);
	useEffect(() => { provider.current = draftIdProvider; }, [draftIdProvider]);
	useEffect(() => {
		mounted.current = true;
		const active = runs.current;
		return () => {
			mounted.current = false;
			// A closed composer cannot finish or remove its uploads, so the server's are discarded too;
			// otherwise the kept draft could not be sent (UPLOAD_PENDING) until /api/send counts them as abandoned.
			for (const run of active.values()) { run.controller.abort(); void discardRun(run, true); }
			active.clear();
		};
	}, []);

	const update = useCallback((id: string, change: Partial<LargeUpload>) => {
		if (!mounted.current) return;
		setUploads((current) => current.map((item) => (item.id === id ? { ...item, ...change } : item)));
	}, []);

	/** The upload's answer as an error in the interface language. */
	const refusal = useCallback(async (response: Response): Promise<UploadError> => {
		const data = await response.json().catch(() => null) as { error?: string; code?: string } | null;
		if (response.status === 401) return new UploadError(t("compose.error.sendSignedOut"));
		if (data?.code === "LINKS_UNAVAILABLE") return new UploadError(t("compose.error.linksUnavailable"));
		if (response.status === 413) return new UploadError(t(data?.error?.startsWith("Too many") ? "compose.upload.tooMany" : data?.error === "File is too large" ? "compose.upload.fileTooLarge" : "compose.upload.tooLarge"));
		return new UploadError(t("compose.upload.failed"));
	}, [t]);

	const run = useCallback(async (id: string, file: File, previous?: Run) => {
		const controller = new AbortController();
		let settleStart: (uploadId: string | null) => void = () => {};
		// Kept after the run ends, so removing a failed upload can still discard it on the server. A retry
		// carries what the attempt before it left there, in case this one never gets as far.
		const entry: Run = {
			controller, started: new Promise((resolve) => { settleStart = resolve; }),
			previous: previous && { draftId: previous.draftId ?? previous.previous?.draftId, uploadId: previous.uploadId ?? previous.previous?.uploadId },
		};
		runs.current.set(id, entry);
		const { signal } = controller;
		try {
			let draftId: string;
			try { draftId = await provider.current(); }
			catch { throw new UploadError(t("compose.error.saveDraft")); }
			if (signal.aborted) throw cancelled();
			entry.draftId = draftId;
			const base = `/api/drafts/${encodeURIComponent(draftId)}/uploads`;
			// Not aborted with the run: the server may create the upload anyway, and its id is needed to discard it.
			const started = await authFetch(base, {
				method: "POST", redirectOnUnauthorized: false,
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: file.name, size: file.size, contentType: file.type || "application/octet-stream", fingerprint: uploadFingerprint(file) }),
			});
			if (!started.ok) throw await refusal(started);
			const answer = await started.json() as StartAnswer;
			entry.uploadId = answer.id ?? answer.attachment?.id;
			settleStart(entry.uploadId ?? null);
			if (signal.aborted) throw cancelled();
			if (answer.attachment) { entry.done = true; update(id, { state: "done", progress: 100, attachment: answer.attachment }); return; }
			if (!answer.id || !answer.partSize) throw new UploadError(t("compose.upload.failed"));
			const { partSize } = answer;
			const { count } = planParts(file.size, partSize);
			const uploaded = answer.uploaded ?? [];
			let sent = uploadedBytes(uploaded, partSize, file.size);
			// Held at 99% until the server has put the parts together.
			const report = (bytes: number) => { if (!signal.aborted) update(id, { progress: Math.min(99, Math.floor((bytes / file.size) * 100)) }); };
			report(sent);
			const partsUrl = `${base}/${encodeURIComponent(answer.id)}`;
			for (const part of nextParts(count, uploaded)) {
				const { start, end } = partRange(part, partSize, file.size);
				const chunk = file.slice(start, end);
				for (let attempt = 0; ; attempt += 1) {
					try {
						await putPart(`${partsUrl}?part=${part}`, chunk, signal, (loaded) => report(sent + loaded));
						break;
					} catch (error) {
						const status = (error as { status?: number }).status;
						// A lost sign-in is said at once; trying again would not bring it back.
						if (status === 401) throw new UploadError(t("compose.error.sendSignedOut"));
						if (signal.aborted || status === 404 || attempt >= PART_RETRIES) throw error;
						await wait(retryDelay(attempt + 1), signal);
					}
				}
				sent += chunk.size;
				report(sent);
			}
			const finished = await authFetch(partsUrl, { method: "POST", signal, redirectOnUnauthorized: false });
			if (finished.status === 404) {
				// A complete whose answer was lost: the file may be on the draft already.
				const draft = await fetchDraft(draftId, { redirectOnUnauthorized: false });
				// Removed meanwhile: the removal deals with the attachment; the chip must not turn "done" again.
				if (signal.aborted) throw cancelled();
				const attachment = draft.attachments?.find((item) => item.id === answer.id);
				if (!attachment) throw new UploadError(t("compose.upload.failed"));
				entry.done = true;
				update(id, { state: "done", progress: 100, attachment });
				return;
			}
			if (!finished.ok) throw await refusal(finished);
			const result = await finished.json() as { attachment?: ComposeStoredAttachment };
			if (signal.aborted) throw cancelled();
			if (!result.attachment) throw new UploadError(t("compose.upload.failed"));
			entry.done = true;
			update(id, { state: "done", progress: 100, attachment: result.attachment });
		} catch (error) {
			settleStart(null);
			if (signal.aborted) return;
			update(id, { state: "failed", error: error instanceof UploadError ? error.message : t("compose.upload.failed") });
		}
	}, [refusal, t, update]);

	/** Tries a failed upload again; the server continues from the parts it holds. */
	const retry = useCallback((id: string) => {
		const item = uploads.find((upload) => upload.id === id);
		if (!item || item.state !== "failed") return;
		update(id, { state: "uploading", error: undefined, progress: 0 });
		void run(id, item.file, runs.current.get(id));
	}, [run, update, uploads]);

	const start = useCallback((file: File) => {
		// The same file picked again continues its failed upload rather than adding a second chip that
		// would share, and on removal discard, the same server upload.
		const same = uploads.find((upload) => uploadFingerprint(upload.file) === uploadFingerprint(file));
		if (same) { retry(same.id); return; }
		const id = crypto.randomUUID();
		setUploads((current) => [...current, { id, file, progress: 0, state: "uploading" }]);
		void run(id, file);
	}, [retry, run, uploads]);

	/**
	 * Removes the file: a running upload stops and is discarded on the server, a finished one is taken off
	 * the draft. The chip turns "removing" first and holds Send until the server has let go: a message sent
	 * meanwhile would carry the file. Resolves false when the server refused; the chip then stays as it was
	 * ("done"), or "failed" for an upload that was stopped.
	 */
	const remove = useCallback(async (item: LargeUpload): Promise<boolean> => {
		const { id } = item;
		const active = runs.current.get(id);
		update(id, { state: "removing" });
		if (item.state !== "done" && active) {
			active.controller.abort();
			// The upload is discarded once its start has answered; if its complete went through meanwhile, the
			// attachment it became is removed instead: at once when this run already knows (the chip had not caught
			// up), otherwise when the upload DELETE answers 404.
			const discarded = active.done && active.draftId && active.uploadId
				? await removeDraftAttachment(active.draftId, active.uploadId).catch(() => false)
				: await discardRun(active);
			if (!discarded) { update(id, { state: "failed", error: t("compose.error.removeAttachment") }); return false; }
		} else if (item.attachment) {
			const draftId = item.attachment.messageId ?? (await provider.current().catch(() => null));
			const response = draftId
				? await authFetch(`/api/drafts/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(item.attachment.id)}`, { method: "DELETE" }).catch(() => null)
				: null;
			if (!response || (!response.ok && response.status !== 404)) { update(id, { state: "done" }); return false; }
		}
		runs.current.delete(id);
		if (mounted.current) setUploads((current) => current.filter((upload) => upload.id !== id));
		return true;
	}, [t, update]);

	const cancel = useCallback((id: string): Promise<boolean> => {
		const pending = removals.current.get(id);
		if (pending) return pending;
		const item = uploads.find((upload) => upload.id === id);
		if (!item || item.state === "removing") return Promise.resolve(true);
		const removal = remove(item).finally(() => removals.current.delete(id));
		removals.current.set(id, removal);
		return removal;
	}, [remove, uploads]);

	/** Forgets every upload, stopping those still running (after a send, or with the draft deleted). */
	const clear = useCallback(() => {
		for (const active of runs.current.values()) active.controller.abort();
		runs.current.clear();
		if (mounted.current) setUploads([]);
	}, []);

	return {
		uploads, start, cancel, retry, clear,
		/** A file is still on its way up, or on its way off the draft: Send waits. */
		busy: uploads.some((upload) => upload.state === "uploading" || upload.state === "removing"),
		/** A file did not make it up: Send waits until it is tried again or removed. */
		failed: uploads.some((upload) => upload.state === "failed"),
	};
}
