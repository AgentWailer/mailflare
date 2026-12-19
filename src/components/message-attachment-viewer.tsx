"use client";

import { Suspense, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { ArrowDownToLine, FileWarning, WalletCards } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { useLanguage } from "@/components/language-provider";
import { authFetch } from "@/lib/auth/client";
import { Skeleton } from "@/components/ui/skeleton";
import type { AttachmentRisk } from "@/lib/email/attachment-risk-types";
import type { MessageAttachmentViewerProps } from "./message-attachment-viewer-types";
import {
	getAttachmentFileUrl,
	getAttachmentPreviewKind,
} from "./message-attachment-viewer-utils";
import { lazyWithReload } from "@/lib/lazy-with-reload";

const PdfAttachmentPreview = lazyWithReload(() => import("./pdf-attachment-preview").then(module => module.default));
const AttachmentRiskNotice = lazyWithReload(() => import("./attachment-risk-notice").then(module => module.default));

/** A download link, or a disabled button while a flagged file waits for the user's agreement. */
function DownloadLink({ href, filename, children, className, label, variant }: { href: string | null; filename: string; children: ReactNode; className?: string; label?: string; variant?: "ghost" }) {
	if (!href) return <Button disabled variant={variant} size={variant ? "sm" : undefined} className={className} aria-label={label} title={label}>{children}</Button>;
	return <Button asChild variant={variant} size={variant ? "sm" : undefined} className={className}><a href={href} download={filename} aria-label={label} title={label}>{children}</a></Button>;
}

function AttachmentPreviewBody({ attachment, messageId, onClose, downloadUrl, openUrl }: { attachment: NonNullable<MessageAttachmentViewerProps["attachment"]>; messageId: string; onClose: () => void; downloadUrl: string | null; openUrl: string | null }) {
	const { t } = useLanguage();
	const [textContent, setTextContent] = useState("");
	const [textError, setTextError] = useState("");
	const [textLoaded, setTextLoaded] = useState(false);
	const [mediaError, setMediaError] = useState(false);
	const [attempt, setAttempt] = useState(0);

	const previewKind = getAttachmentPreviewKind(attachment);
	const previewUrl = getAttachmentFileUrl(messageId, attachment.id, "preview");

	useEffect(() => {
		if (previewKind !== "text") return;
		let cancelled = false;
		const controller = new AbortController();

		authFetch(previewUrl, { signal: controller.signal })
			.then(async (response) => {
				if (!response.ok) throw new Error(t("attachment.loadFailed"));
				const content = await response.text();
				if (!cancelled) { setTextContent(content); setTextLoaded(true); }
			})
			.catch((error) => {
				if (!cancelled) {
					setTextError(error instanceof Error ? error.message : t("attachment.loadFailed"));
				}
			});

		return () => {
			cancelled = true;
			controller.abort();
		};
	}, [previewKind, previewUrl, t, attempt]);

	return (
		<div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-neutral-100">
			{!mediaError && previewKind === "image" && (
				// eslint-disable-next-line @next/next/no-img-element -- The authenticated original attachment must remain full resolution and private.
				<img
					key={`${previewUrl}:${attempt}`}
					onError={() => setMediaError(true)}
					src={previewUrl}
					alt={attachment.filename}
					className="max-h-full max-w-full object-contain"
				/>
			)}
			{previewKind === "pdf" && (
				<Suspense fallback={<div role="status" className="p-6 text-sm">{t("nav.loadingPage")}</div>}><PdfAttachmentPreview key={previewUrl} url={previewUrl} onClose={onClose} /></Suspense>
			)}
			{previewKind === "wallet" && <div className="flex max-w-md flex-col items-center gap-4 px-6 text-center">
				<WalletCards className="h-12 w-12 text-neutral-700" aria-hidden="true" />
				<h2 className="text-lg font-semibold">{t("attachment.wallet")}</h2>
				<p className="text-sm text-neutral-600">{t("attachment.walletDescription")}</p>
				{openUrl ? <Button asChild><a href={openUrl} target="_blank" rel="noopener noreferrer">{t("attachment.openWallet")}</a></Button> : <Button disabled>{t("attachment.openWallet")}</Button>}
			</div>}
			{!mediaError && previewKind === "audio" && (
				<audio key={`${previewUrl}:${attempt}`} onError={() => setMediaError(true)} src={previewUrl} controls className="w-[min(560px,90%)]" />
			)}
			{!mediaError && previewKind === "video" && (
				<video key={`${previewUrl}:${attempt}`} onError={() => setMediaError(true)} playsInline src={previewUrl} controls className="max-h-full max-w-full" />
			)}
			{previewKind === "text" && (
				textError || textLoaded ? (
					<pre className="h-full w-full overflow-auto whitespace-pre-wrap p-5 text-sm text-neutral-800">
						{textError || textContent}
					</pre>
				) : (
					<div className="h-full w-full space-y-3 bg-white p-5">
						<Skeleton className="h-4 w-full" />
						<Skeleton className="h-4 w-11/12" />
						<Skeleton className="h-4 w-4/5" />
					</div>
				)
			)}
			{(previewKind === "unsupported" || mediaError) && (
				<div className="flex flex-col items-center gap-3 px-6 text-center">
					<FileWarning className="h-10 w-10 text-neutral-400" />
					<p className="text-sm text-neutral-600">
						{t(mediaError ? "attachment.loadFailed" : "attachment.unsupported")}
					</p>
					{mediaError && <Button variant="outline" onClick={() => { setMediaError(false); setAttempt(value => value + 1); }}>{t("message.retry")}</Button>}
					<DownloadLink href={downloadUrl} filename={attachment.filename}>{t("attachment.download")}</DownloadLink>
				</div>
			)}
		</div>
	);
}

/** The server's verdict on a file: from its name with the message, and for an archive also from its contents. */
function useAttachmentRisk(attachment: MessageAttachmentViewerProps["attachment"], messageId: string, open: boolean) {
	const [checked, setChecked] = useState<{ key: string; risk: AttachmentRisk | null } | null>(null);
	const key = attachment ? `${messageId}:${attachment.id}` : "";
	// Only an archive's verdict can change once its contents are read. (Kept inline: a shared module would
	// become a startup request of its own.)
	const archive = !!attachment && open && !!attachment.risk?.reasons.some((reason) => reason.code === "archive");
	useEffect(() => {
		if (!archive || !attachment) return;
		const controller = new AbortController();
		void authFetch(getAttachmentFileUrl(messageId, attachment.id, "risk"), { signal: controller.signal })
			.then(async (response) => (response.ok ? await response.json() as AttachmentRisk : null))
			.catch(() => null)
			// An archive that could not be checked keeps the warning it already has.
			.then((risk) => { if (!controller.signal.aborted) setChecked({ key, risk }); });
		return () => controller.abort();
	}, [archive, attachment, key, messageId]);
	const result = checked?.key === key ? checked : null;
	return { risk: result?.risk ?? attachment?.risk ?? null, checking: archive && !result };
}

export function MessageAttachmentViewer({ attachment, messageId, onOpenChange, open, downloadOnly }: MessageAttachmentViewerProps) {
	const { t } = useLanguage();
	const { risk, checking } = useAttachmentRisk(attachment, messageId, open);
	const [acknowledged, setAcknowledged] = useState<string | null>(null);
	if (!attachment) return null;
	const key = `${messageId}:${attachment.id}`;
	const flagged = !!risk && risk.level !== "ok";
	const agreed = acknowledged === key && !checking;
	const downloadUrl = !flagged ? getAttachmentFileUrl(messageId, attachment.id, "download")
		: agreed ? getAttachmentFileUrl(messageId, attachment.id, "acknowledged-download") : null;
	const openUrl = !flagged ? getAttachmentFileUrl(messageId, attachment.id, "open")
		: agreed ? getAttachmentFileUrl(messageId, attachment.id, "acknowledged-open") : null;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent data-attachment-viewer style={{ paddingLeft: "env(safe-area-inset-left)", paddingRight: "env(safe-area-inset-right)" }} className="flex h-[min(92dvh,1000px)] w-[min(1200px,calc(100vw-48px))] max-h-[calc(100dvh-48px)] flex-col overflow-hidden p-0 md:p-0 max-lg:inset-0 max-lg:h-[100dvh] max-lg:max-h-[100dvh] max-lg:w-full max-lg:translate-x-0 max-lg:translate-y-0 max-lg:rounded-none" closeClassName="right-[max(8px,env(safe-area-inset-right))] top-[max(8px,env(safe-area-inset-top))] flex h-11 w-11 items-center justify-center p-0">
				<DialogHeader className="mb-0 flex shrink-0 flex-row items-center gap-2 space-y-0 border-b border-neutral-200 pb-2 pl-3 pr-14 pt-[max(8px,env(safe-area-inset-top))]">
					<DialogTitle className="min-w-0 flex-1 truncate text-sm">{attachment.filename}</DialogTitle>
					<DialogDescription className="sr-only">{attachment.type}</DialogDescription>
					<DownloadLink href={downloadUrl} filename={attachment.filename} variant="ghost" className="h-11 w-11 shrink-0 p-0" label={t("attachment.download")}><ArrowDownToLine className="h-5 w-5" /></DownloadLink>
				</DialogHeader>

				{flagged && <Suspense fallback={null}>
					<AttachmentRiskNotice risk={risk} checking={checking} acknowledged={acknowledged === key} onAcknowledgedChange={(value) => setAcknowledged(value ? key : null)} />
				</Suspense>}
				{downloadOnly
					? <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-neutral-100 px-6 text-center">
						<FileWarning className="h-10 w-10 text-neutral-400" aria-hidden="true" />
						<p className="text-sm text-neutral-600">{t("attachment.unsupported")}</p>
						<DownloadLink href={downloadUrl} filename={attachment.filename}>{t("attachment.download")}</DownloadLink>
					</div>
					: <AttachmentPreviewBody key={key} attachment={attachment} messageId={messageId} onClose={() => onOpenChange(false)} downloadUrl={downloadUrl} openUrl={openUrl} />}
			</DialogContent>
		</Dialog>
	);
}
