"use client";

import { useRef, useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { TranslationKey } from "@/lib/i18n/types";

// Reloading is left to the person: other work may be open on the page (an upload, a send, an undo offer).
function ReloadButton() {
	const { t } = useLanguage();
	return <button type="button" onClick={() => window.location.reload()} className="min-h-11 rounded-xl border border-neutral-200 px-4 text-sm text-blue-700 hover:bg-blue-50">{t("list.loadFailed.reload")}</button>;
}

/** In place of a part of the page whose code could not be downloaded, usually because a deploy replaced it. */
export function LoadFailedNotice({ messageKey = "nav.partLoadFailed", className = "" }: { messageKey?: TranslationKey; className?: string }) {
	const { t } = useLanguage();
	return <div role="alert" data-load-failed className={`space-y-3 px-6 py-4 ${className}`}>
		<p className="text-sm text-neutral-600">{t(messageKey)}</p>
		<ReloadButton />
	</div>;
}

/** The same for something that opens over the page; closing it is cancelling what was opened. */
export function LoadFailedDialog({ onClose }: { onClose?: () => void }) {
	const { t } = useLanguage();
	const [open, setOpen] = useState(true);
	const titleRef = useRef<HTMLHeadingElement>(null);
	return <Dialog open={open} onOpenChange={next => { if (next) return; setOpen(false); onClose?.(); }}>
		{/* Focus the message, not Reload: a held Enter that opened this must not reload the page. */}
		<DialogContent aria-describedby={undefined} className="space-y-4" onOpenAutoFocus={event => { event.preventDefault(); titleRef.current?.focus(); }}>
			<DialogTitle ref={titleRef} tabIndex={-1} className="pr-8 text-sm font-normal text-neutral-600 outline-none">{t("nav.partLoadFailed")}</DialogTitle>
			<ReloadButton />
		</DialogContent>
	</Dialog>;
}
