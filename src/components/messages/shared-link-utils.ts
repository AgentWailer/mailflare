import type { SharedLinkState, SharedLinkView } from "./shared-link-types";

/** Ended wins over expired: the sender ended it on purpose. */
export function getSharedLinkState(link: Pick<SharedLinkView, "expiresAt" | "revokedAt">, now = Date.now()): SharedLinkState {
	if (link.revokedAt) return "ended";
	return new Date(link.expiresAt).getTime() <= now ? "expired" : "active";
}

/** The signed-in download goes through the message that owns the file, which for a forward is the original. */
export function linkedFileHref(file: SharedLinkView["files"][number]): string {
	return `/api/messages/${encodeURIComponent(file.messageId)}/attachments/${encodeURIComponent(file.attachmentId)}`;
}

/** The message's own attachments that are not part of its link; linked ones are listed with the link. */
export function withoutLinkedAttachments<T extends { id: string }>(attachments: T[], link: SharedLinkView | null | undefined): T[] {
	if (!link?.files.length) return attachments;
	const linked = new Set(link.files.map((file) => file.attachmentId));
	return attachments.filter((attachment) => !linked.has(attachment.id));
}
