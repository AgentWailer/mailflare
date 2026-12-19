"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { authFetch, getAuthHeaders } from "@/lib/auth/client";
import type { ComposeStoredAttachment, LargeUpload } from "./types";
import { fetchDraft } from "./utils";
import { nextParts, PART_RETRIES, partRange, planParts, retryDelay, uploadedBytes, uploadFingerprint } from "./large-upload-utils";

type Run = { controller: AbortController; draftId?: string; uploadId?: string };
type StartAnswer = { id?: string; partSize?: number; parts?: number; uploaded?: number[]; attachment?: ComposeStoredAttachment; error?: string; code?: string };

class UploadError extends Error {}

function cancelled(): DOMException {
	return new DOMException("Upload cancelled", "AbortError");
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
	const mounted = useRef(true);
	const provider = useRef(draftIdProvider);
	useEffect(() => { provider.current = draftIdProvider; }, [draftIdProvider]);
	useEffect(() => {
		mounted.current = true;
		const active = runs.current;
		return () => {
			mounted.current = false;
			for (const run of active.values()) run.controller.abort();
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
		if (response.status === 413) return new UploadError(t(data?.error?.startsWith("Too many") ? "compose.upload.tooMany" : "compose.upload.tooLarge"));
		return new UploadError(t("compose.upload.failed"));
	}, [t]);

	const run = useCallback(async (id: string, file: File) => {
		const controller = new AbortController();
		// Kept after the run ends, so removing a failed upload can still discard it on the server.
		const entry: Run = { controller };
		runs.current.set(id, entry);
		const { signal } = controller;
		try {
			let draftId: string;
			try { draftId = await provider.current(); }
			catch { throw new UploadError(t("compose.error.saveDraft")); }
			if (signal.aborted) throw cancelled();
			entry.draftId = draftId;
			const base = `/api/drafts/${encodeURIComponent(draftId)}/uploads`;
			const started = await authFetch(base, {
				method: "POST", signal, redirectOnUnauthorized: false,
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: file.name, size: file.size, contentType: file.type || "application/octet-stream", fingerprint: uploadFingerprint(file) }),
			});
			if (!started.ok) throw await refusal(started);
			const answer = await started.json() as StartAnswer;
			if (answer.attachment) { update(id, { state: "done", progress: 100, attachment: answer.attachment }); return; }
			if (!answer.id || !answer.partSize) throw new UploadError(t("compose.upload.failed"));
			entry.uploadId = answer.id;
			const { partSize } = answer;
			const { count } = planParts(file.size, partSize);
			const uploaded = answer.uploaded ?? [];
			let sent = uploadedBytes(uploaded, partSize, file.size);
			// Held at 99% until the server has put the parts together.
			const report = (bytes: number) => update(id, { progress: Math.min(99, Math.floor((bytes / file.size) * 100)) });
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
						if (signal.aborted || (error as { status?: number }).status === 404 || attempt >= PART_RETRIES) throw error;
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
				const attachment = draft.attachments?.find((item) => item.id === answer.id);
				if (!attachment) throw new UploadError(t("compose.upload.failed"));
				update(id, { state: "done", progress: 100, attachment });
				return;
			}
			if (!finished.ok) throw await refusal(finished);
			const result = await finished.json() as { attachment?: ComposeStoredAttachment };
			if (!result.attachment) throw new UploadError(t("compose.upload.failed"));
			update(id, { state: "done", progress: 100, attachment: result.attachment });
		} catch (error) {
			if (signal.aborted) return;
			update(id, { state: "failed", error: error instanceof UploadError ? error.message : t("compose.upload.failed") });
		}
	}, [refusal, t, update]);

	/** Tries a failed upload again; the server continues from the parts it holds. */
	const retry = useCallback((id: string) => {
		const item = uploads.find((upload) => upload.id === id);
		if (!item || item.state !== "failed") return;
		update(id, { state: "uploading", error: undefined, progress: 0 });
		void run(id, item.file);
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
	 * the draft. Resolves false when the server refused, and the chip stays.
	 */
	const cancel = useCallback(async (id: string): Promise<boolean> => {
		const item = uploads.find((upload) => upload.id === id);
		if (!item) return true;
		const active = runs.current.get(id);
		active?.controller.abort();
		runs.current.delete(id);
		if (item.state === "done" && item.attachment) {
			const draftId = item.attachment.messageId ?? (await provider.current().catch(() => null));
			if (!draftId) return false;
			const response = await authFetch(`/api/drafts/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(item.attachment.id)}`, { method: "DELETE" }).catch(() => null);
			if (!response || (!response.ok && response.status !== 404)) return false;
		} else if (active?.draftId && active.uploadId) {
			await authFetch(`/api/drafts/${encodeURIComponent(active.draftId)}/uploads/${encodeURIComponent(active.uploadId)}`, { method: "DELETE" }).catch(() => null);
		}
		if (mounted.current) setUploads((current) => current.filter((upload) => upload.id !== id));
		return true;
	}, [uploads]);

	/** Forgets every upload, stopping those still running (after a send, or with the draft deleted). */
	const clear = useCallback(() => {
		for (const active of runs.current.values()) active.controller.abort();
		runs.current.clear();
		if (mounted.current) setUploads([]);
	}, []);

	return { uploads, start, cancel, retry, clear, busy: uploads.some((upload) => upload.state === "uploading") };
}
