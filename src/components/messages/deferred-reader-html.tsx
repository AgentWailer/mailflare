import { Suspense, type ComponentProps } from "react";
import { useLanguage } from "@/components/language-provider";
import { MessageDetailSkeleton } from "@/components/page-skeletons";
import { lazyWithReload } from "@/lib/lazy-with-reload";
import type ReaderHtmlComponent from "./reader-html";

type ReaderHtmlProps = ComponentProps<typeof ReaderHtmlComponent>;

// Only the HTML path needs the parser and sanitizer. Never insert raw HTML while it loads.
const ReaderHtml = lazyWithReload(() => import("./reader-html").then(module => module.default), ReaderUnavailable);

export function DeferredReaderHtml(props: ReaderHtmlProps) {
	return <Suspense fallback={<MessageDetailSkeleton />}><ReaderHtml {...props} /></Suspense>;
}

/** The renderer could not be loaded even after a reload, or the device is offline. */
function ReaderUnavailable({ quoted }: ReaderHtmlProps) {
	const { t } = useLanguage();
	if (quoted) return null;
	return <div role="alert" className="space-y-3 px-6 py-4">
		<p className="text-sm text-neutral-600">{t("message.loadFailed")}</p>
		<button type="button" onClick={() => window.location.reload()} className="min-h-11 rounded-xl border border-neutral-200 px-4 text-sm text-blue-700 hover:bg-blue-50">{t("list.loadFailed.reload")}</button>
	</div>;
}
