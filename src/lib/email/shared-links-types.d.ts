import type { sharedLinks } from "@/db/schema";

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
	files: { attachmentId: string; filename: string; size: number; downloadCount: number }[];
}

export interface EnsureSharedLinkInput {
	messageId: string;
	userId: string;
	attachmentIds: string[];
	expiryDays: number;
}
