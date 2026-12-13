import type { MessageAttachment } from "@/app/(dashboard)/inbox/[messageId]/types";
import { EmailHtmlRenderer } from "./email-html-renderer";
import { QuotedEmailToggle } from "./quoted-email-toggle";
import { resolveInlineAttachmentUrls } from "./inline-attachments";

export default function ReaderHtml({ html, messageId, attachments, quoted, className }: {
	html: string;
	messageId: string;
	attachments: MessageAttachment[];
	quoted?: boolean;
	className?: string;
}) {
	const resolved = resolveInlineAttachmentUrls(html, messageId, attachments);
	if (!resolved) return null;
	return quoted ? <QuotedEmailToggle html={resolved} /> : <EmailHtmlRenderer className={className} html={resolved} />;
}
