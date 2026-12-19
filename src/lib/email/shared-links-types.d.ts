import type { sharedLinks } from "@/db/schema";
import type { AttachmentRisk } from "@/lib/email/attachment-risk-types";

export type SharedLink = typeof sharedLinks.$inferSelect;

export interface SharedLinkFile {
	attachmentId: string;
	filename: string;
	size: number;
	contentType: string;
	r2Key: string;
	downloadCount: number;
}

export interface ResolvedSharedLink {
	link: SharedLink;
	files: SharedLinkFile[];
	senderAddress: string;
}

export interface SharedLinkSummary {
	url: string;
	expiresAt: Date;
	revokedAt: Date | null;
	/**
	 * messageId is the message that owns the file: the original, for a file a forward references. `risk` is set,
	 * from the name and type, when the file is flagged; its download then needs the reader's agreement.
	 */
	files: { attachmentId: string; messageId: string; filename: string; type: string; size: number; downloadCount: number; risk?: AttachmentRisk }[];
}

export interface EnsureSharedLinkInput {
	messageId: string;
	userId: string;
	attachmentIds: string[];
	expiryDays: number;
}
