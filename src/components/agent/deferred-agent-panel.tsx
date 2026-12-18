"use client";

import { Suspense, useState } from "react";
import { ConversationSkeleton } from "./conversation-skeleton";
import type { AgentPanelProps } from "./types";
import { LoadFailedDialog } from "@/components/load-failed-notice";
import { lazyWithReload } from "@/lib/lazy-with-reload";

const AgentPanel = lazyWithReload(() => import("./agent-panel").then(module => module.AgentPanel), ({ open, onClose }) => open && <LoadFailedDialog onClose={onClose} />);

/** Do not download Markdown/chat code for a closed assistant; retain its state after first use. */
export function DeferredAgentPanel(props: AgentPanelProps) {
	const [visited, setVisited] = useState(props.open);
	if (props.open && !visited) setVisited(true);
	if (!props.open && !visited) return null;
	return <Suspense fallback={<ConversationSkeleton />}><AgentPanel {...props} /></Suspense>;
}
