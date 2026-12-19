import type { AttachmentRisk } from "@/lib/email/attachment-risk-types";

/** A sent message's download link as the reader receives it (dates are ISO strings over JSON). */
export type SharedLinkView = {
	url: string;
	expiresAt: string;
	revokedAt: string | null;
	/**
	 * messageId is the message that owns the file: the original, for a file a forward references. A flagged file
	 * carries its `risk` and is downloaded through the attachment viewer's warning.
	 */
	files: Array<{ attachmentId: string; messageId: string; filename: string; type?: string; size: number; downloadCount: number; risk?: AttachmentRisk }>;
};

export type SharedLinkState = "active" | "ended" | "expired";

export type SharedLinkFilesProps = {
	/** The sent message the link belongs to. Mount with key={messageId} so local state starts fresh per message. */
	messageId: string;
	sharedLink: SharedLinkView;
	className?: string;
};
