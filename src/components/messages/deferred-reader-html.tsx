import { Suspense, type ComponentProps } from "react";
import { LoadFailedNotice } from "@/components/load-failed-notice";
import { MessageDetailSkeleton } from "@/components/page-skeletons";
import { lazyWithReload } from "@/lib/lazy-with-reload";
import type ReaderHtmlComponent from "./reader-html";

type ReaderHtmlProps = ComponentProps<typeof ReaderHtmlComponent>;

// Only the HTML path needs the parser and sanitizer. Never insert raw HTML while it loads.
// A message's quote follows its own text: once that already says the email could not be shown, the quote
// does not say it again; a message that is all quote has only the quote to say it.
const ReaderHtml = lazyWithReload(() => import("./reader-html").then(module => module.default), ({ quoted }) => <LoadFailedNotice messageKey="message.loadFailed" className={quoted ? "[[data-load-failed]+&]:hidden" : ""} />);

export function DeferredReaderHtml(props: ReaderHtmlProps) {
	return <Suspense fallback={<MessageDetailSkeleton />}><ReaderHtml {...props} /></Suspense>;
}
