/** A sent message's download link as the reader receives it (dates are ISO strings over JSON). */
export type SharedLinkView = {
	url: string;
	expiresAt: string;
	revokedAt: string | null;
	/** messageId is the message that owns the file: the original, for a file a forward references. */
	files: Array<{ attachmentId: string; messageId: string; filename: string; size: number; downloadCount: number }>;
};

export type SharedLinkState = "active" | "ended" | "expired";

export type SharedLinkFilesProps = {
	/** The sent message the link belongs to. Mount with key={messageId} so local state starts fresh per message. */
	messageId: string;
	sharedLink: SharedLinkView;
	className?: string;
};
