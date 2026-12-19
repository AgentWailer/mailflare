import type { AttachmentContent } from "@/lib/email/attachment-types";

export interface SendRequestPayload {
	attachments?: AttachmentContent[];
	from: string;
	html?: string;
	mailboxId?: string;
	subject: string;
	text?: string;
	to: string;
	cc?: string;
	bcc?: string;
	inReplyTo?: string;
	references?: string;
	threadId?: string;
	/** Draft whose stored attachments (e.g. forwarded files) should be sent along. */
	draftId?: string;
	scheduledAt?: string;
	/** Hold the message this many seconds before delivery so the sender can take it back. */
	undoSeconds?: string | number;
	/** Days a download link for the message's large files stays valid: 7, 30 or 90 (others become 30). */
	linkExpiryDays?: string | number;
}
