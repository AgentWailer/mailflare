import type { MessageAttachment } from "@/app/(dashboard)/inbox/[messageId]/types";

export interface MessageAttachmentViewerProps {
	attachment: MessageAttachment | null;
	messageId: string;
	onOpenChange: (open: boolean) => void;
	open: boolean;
	/** Never fetch or play the file here: only its warning, the agreement and the download. */
	downloadOnly?: boolean;
}

export type AttachmentPreviewKind =
	| "audio"
	| "image"
	| "pdf"
	| "text"
	| "unsupported"
	| "wallet"
	| "video";
