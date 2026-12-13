import { lazy, Suspense, type ComponentProps } from "react";
import { MessageDetailSkeleton } from "@/components/page-skeletons";

// Only the HTML path needs the parser and sanitizer. Never insert raw HTML while it loads.
const ReaderHtml = lazy(() => import("./reader-html"));

export function DeferredReaderHtml(props: ComponentProps<typeof ReaderHtml>) {
	return <Suspense fallback={<MessageDetailSkeleton />}><ReaderHtml {...props} /></Suspense>;
}
