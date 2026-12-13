import { resolveEmailCidUrls } from "@/lib/email/html";
import type { MessageAttachment } from "@/app/(dashboard)/inbox/[messageId]/types";

export function getAttachmentUrl(messageId: string, attachmentId: string): string {
	return `/api/messages/${messageId}/attachments/${attachmentId}?preview=1`;
}

export function resolveInlineAttachmentUrls(
	htmlBody: string | null,
	messageId: string,
	attachments: MessageAttachment[],
): string | null {
	if (!htmlBody) return null;

	const urls = new Map<string, string>();
	for (const attachment of attachments) {
		if (attachment.contentId) urls.set(attachment.contentId.replace(/^<|>$/g, ""), getAttachmentUrl(messageId, attachment.id));
	}
	return resolveEmailCidUrls(htmlBody, urls);
}
