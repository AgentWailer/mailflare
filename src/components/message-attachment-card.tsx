"use client";

import { ArrowDownToLine, ArrowUpRight, Play } from "lucide-react";
import { formatAttachmentSize } from "@/app/(dashboard)/inbox/[messageId]/utils";
import { useLanguage } from "@/components/language-provider";
import type { MessageAttachmentCardProps } from "./message-attachment-card-types";
import { getAttachmentFileUrl, getAttachmentPreviewKind } from "./message-attachment-viewer-utils";
import { getAttachmentVisual } from "./message-attachment-card-utils";

export function MessageAttachmentCard({
	attachment,
	messageId,
	onPreview,
}: MessageAttachmentCardProps) {
	const { t } = useLanguage();
	const visual = getAttachmentVisual(attachment);
	const Icon = visual.icon;
	const previewUrl = getAttachmentFileUrl(messageId, attachment.id, "preview");
	// A flagged file declared as a pass goes through the viewer and its warning like any other.
	const wallet = getAttachmentPreviewKind(attachment) === "wallet" && !attachment.risk;
	const className = "group flex w-full items-center gap-3 rounded-lg border border-neutral-200 p-2.5 text-left transition-colors hover:border-blue-200 hover:bg-blue-50/40";

	const content = <>
			{visual.thumbnail === "image" && (
				// eslint-disable-next-line @next/next/no-img-element -- The attachment endpoint requires the browser session cookie and must not enter a shared image cache.
				<img
					width={56} height={56} decoding="async"
					src={previewUrl}
					alt=""
					loading="lazy"
					className="h-14 w-14 shrink-0 rounded-md bg-neutral-100 object-cover"
				/>
			)}
			{visual.thumbnail === "video" && (
				<span className="relative h-14 w-14 shrink-0 overflow-hidden rounded-md bg-neutral-900">
					<video
						src={previewUrl}
						muted
						preload="metadata"
						playsInline
						className="h-full w-full object-cover"
					/>
					<span className="absolute inset-0 flex items-center justify-center bg-neutral-950/20">
						<Play className="h-5 w-5 fill-white text-white" />
					</span>
				</span>
			)}
			{visual.thumbnail === null && (
				<span className={`flex h-14 w-14 shrink-0 items-center justify-center rounded-md ${visual.iconClassName}`}>
					<Icon className="h-6 w-6" />
				</span>
			)}
			<span className="min-w-0 flex-1 text-left">
				<span className="block truncate text-sm font-medium text-neutral-900">
					{attachment.filename}
				</span>
				<span className="mt-0.5 block truncate text-xs text-neutral-500">
					{t(visual.labelKey)} · {formatAttachmentSize(attachment.size)}
					{attachment.risk && <> · <span data-attachment-risk={attachment.risk.level} className={attachment.risk.level === "blocked" ? "font-medium text-red-700" : "font-medium text-amber-800"}>{t("attachment.risk.flagged")}</span></>}
				</span>
			</span>
			{wallet ? <ArrowUpRight className="h-4 w-4 shrink-0 text-neutral-400" /> : <ArrowDownToLine className="h-4 w-4 shrink-0 text-neutral-400 transition-colors group-hover:text-blue-600" />}
	</>;
	// A user-activated top-level URL lets iOS handle the signed pass in Wallet.
	return wallet ? <a href={getAttachmentFileUrl(messageId, attachment.id, "open")} target="_blank" rel="noopener noreferrer" className={className}>{content}</a>
		: <button type="button" onClick={() => onPreview(attachment)} className={className}>{content}</button>;
}
