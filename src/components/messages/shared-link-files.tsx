"use client";

import { useEffect, useRef, useState } from "react";
import { Link2 } from "lucide-react";
import type { MessageAttachment } from "@/app/(dashboard)/inbox/[messageId]/types";
import { confirmDialog } from "@/components/confirm-dialog";
import { useLanguage } from "@/components/language-provider";
import { MessageAttachmentViewer } from "@/components/message-attachment-viewer";
import { formatAttachmentSize } from "@/app/(dashboard)/inbox/[messageId]/utils";
import { authFetch } from "@/lib/auth/client";
import { invalidateMessageDetails } from "@/lib/messages/detail-cache";
import { formatUserDate } from "@/lib/time/utils";
import { cn } from "@/lib/utils";
import type { SharedLinkFilesProps, SharedLinkView } from "./shared-link-types";
import { getSharedLinkState, linkedFileHref, toViewerAttachment } from "./shared-link-utils";

const COPIED_MS = 2000;

/**
 * The files a sent message delivered as a download link, with how often each was downloaded, how long
 * the link lasts, and the actions to copy or end it. The files still download here through the
 * signed-in attachment route; only the public link ends. A flagged file opens in the attachment viewer without a
 * preview: nothing of it is fetched, and its warning must be agreed to before it downloads.
 */
export function SharedLinkFiles({ messageId, sharedLink, className }: SharedLinkFilesProps) {
	const { t } = useLanguage();
	// Ended here wins; otherwise follow the props, so a refetch that brings a newer revokedAt shows "ended".
	const [localRevokedAt, setLocalRevokedAt] = useState<string | null>(null);
	const revokedAt = localRevokedAt ?? sharedLink.revokedAt;
	const [copied, setCopied] = useState(false);
	const [manualCopy, setManualCopy] = useState(false);
	const [ending, setEnding] = useState(false);
	const [endFailed, setEndFailed] = useState(false);
	const [preview, setPreview] = useState<MessageAttachment | null>(null);
	const copiedTimer = useRef<number | null>(null);
	useEffect(() => () => { if (copiedTimer.current) window.clearTimeout(copiedTimer.current); }, []);
	const state = getSharedLinkState({ expiresAt: sharedLink.expiresAt, revokedAt });

	async function copy() {
		try {
			if (!navigator.clipboard) throw new Error("Clipboard unavailable");
			await navigator.clipboard.writeText(sharedLink.url);
		} catch {
			// Refused or missing clipboard: show the address to copy by hand.
			setManualCopy(true);
			return;
		}
		setManualCopy(false);
		setCopied(true);
		if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
		copiedTimer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
	}

	async function end() {
		const confirmed = await confirmDialog({ title: t("sharedLink.endConfirm"), confirmLabel: t("sharedLink.end"), destructive: true });
		if (!confirmed) return;
		setEnding(true);
		setEndFailed(false);
		try {
			const response = await authFetch(`/api/messages/${encodeURIComponent(messageId)}/shared-link`, { method: "DELETE" });
			if (!response.ok) throw new Error(`End link failed: ${response.status}`);
			const data = (await response.json()) as { sharedLink?: SharedLinkView | null };
			setLocalRevokedAt(data.sharedLink?.revokedAt ?? new Date().toISOString());
			setManualCopy(false);
			// A cached detail would otherwise show the link as live when the message is opened again.
			invalidateMessageDetails([messageId]);
		} catch {
			setEndFailed(true);
		} finally {
			setEnding(false);
		}
	}

	const status = state === "ended"
		? t("sharedLink.ended")
		: state === "expired"
			? t("sharedLink.expired")
			: t("sharedLink.validUntil", { date: formatUserDate(sharedLink.expiresAt, { day: "2-digit", month: "short", year: "numeric" }) });
	const actionClass = "rounded-md px-1.5 py-0.5 font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50";

	return (
		<div className={cn("text-xs", className)} data-shared-link-state={state}>
			{sharedLink.files.length > 0 && (
				<ul className="flex flex-wrap gap-2">
					{sharedLink.files.map((file) => {
						const fileClass = "inline-flex max-w-full items-center gap-1.5 rounded-md border border-neutral-200 bg-white px-2.5 py-1 text-left text-neutral-700 hover:bg-neutral-50";
						const content = <>
							<Link2 className="h-3 w-3 shrink-0" aria-hidden="true" />
							<span className="max-w-48 truncate">{file.filename}</span>
							<span className="shrink-0 text-neutral-500">{formatAttachmentSize(file.size)}</span>
							<span className="shrink-0 text-neutral-500">· {t("sharedLink.downloads", { count: file.downloadCount })}</span>
							{file.risk && <span data-attachment-risk={file.risk.level} className={cn("shrink-0 font-medium", file.risk.level === "blocked" ? "text-red-700" : "text-amber-800")}>· {t("attachment.risk.flagged")}</span>}
						</>;
						return (
							<li key={file.attachmentId} className="min-w-0 max-w-full">
								{file.risk
									? <button type="button" onClick={() => setPreview(toViewerAttachment(file))} className={fileClass}>{content}</button>
									: <a href={linkedFileHref(file)} className={fileClass}>{content}</a>}
							</li>
						);
					})}
				</ul>
			)}
			<div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-neutral-600">
				<Link2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
				<span className={cn(state !== "active" && "font-medium text-neutral-800")}>{status}</span>
				{state === "active" && (
					<>
						<button type="button" onClick={() => void copy()} className={actionClass}>{t("sharedLink.copy")}</button>
						<button type="button" onClick={() => void end()} disabled={ending} className={cn(actionClass, "text-red-700 hover:bg-red-50")}>{t("sharedLink.end")}</button>
					</>
				)}
				<span role="status" aria-live="polite" className="text-neutral-500">{copied ? t("sharedLink.copied") : ""}</span>
			</div>
			{manualCopy && state === "active" && (
				<label className="mt-2 block text-neutral-600">
					<span className="block">{t("sharedLink.copyManual")}</span>
					<input
						type="text"
						readOnly
						value={sharedLink.url}
						autoFocus
						onFocus={(event) => event.currentTarget.select()}
						className="mt-1 w-full max-w-md rounded-md border border-neutral-200 bg-white px-2 py-1 font-mono text-xs text-neutral-800"
					/>
				</label>
			)}
			{endFailed && <p role="alert" className="mt-1 text-red-700">{t("sharedLink.endFailed")}</p>}
			<MessageAttachmentViewer
				downloadOnly
				attachment={preview}
				messageId={preview?.messageId ?? messageId}
				open={preview !== null}
				onOpenChange={(open) => { if (!open) setPreview(null); }}
			/>
		</div>
	);
}
