import type { SharedLinkView } from "@/components/messages/shared-link-types";
import type { Message } from "@/hooks/types";

export type CachedMessageDetail = {
	message?: Message;
	body?: { htmlBody: string | null; textBody: string | null } | null;
	attachments?: Array<{
		contentId: string | null;
		disposition: "attachment" | "inline";
		filename: string;
		id: string;
		messageId: string;
		size: number;
		type: string;
	}>;
	unsubscribeUrl?: string | null;
	scheduledAt?: string | null;
	sharedLink?: SharedLinkView;
	error?: string;
};
