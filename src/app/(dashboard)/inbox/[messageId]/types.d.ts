import type { SharedLinkView } from "@/components/messages/shared-link-types";
import type { AttachmentRisk } from "@/lib/email/attachment-risk-types";
import type { Message } from "@/hooks/types";
import type { ReplyContentParts } from "@/lib/email/reply-content-types";

export type MessageDetailResponse = {
	message?: Message;
	body?: {
		htmlBody: string | null;
		textBody: string | null;
	} | null;
	attachments?: MessageAttachment[];
	unsubscribeUrl?: string | null;
	/** ISO time a queued message is waiting to be sent, when it is a scheduled send. */
	scheduledAt?: string | null;
	deliveryStatus?: "queued" | "sending" | "failed" | "unknown";
	deliveryError?: string | null;
	/** Present on an outbound message whose files went out as a download link. */
	sharedLink?: SharedLinkView;
	error?: string;
};

export type MessageAttachment = {
	contentId: string | null;
	disposition: "attachment" | "inline";
	filename: string;
	id: string;
	messageId: string;
	size: number;
	type: string;
	/** Set by the server when the file's name or type is risky. */
	risk?: AttachmentRisk;
};

export type MessageBodyDisplay = ReplyContentParts & {
	htmlBody: string | null;
	/** Quoted/forwarded HTML a Mailflare composer folded under the message, shown collapsed. */
	quotedHtml: string | null;
	hasQuotedContent: boolean;
};
