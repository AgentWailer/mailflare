export type AgentSendSnapshot = {
	from: string;
	to: string;
	cc: string | null;
	bcc: string | null;
	subject: string;
	text: string | null;
	html: string | null;
	inReplyTo: string | null;
	references: string | null;
	threadId: string | null;
	mailboxId: string;
	scheduledAt: string | null;
	attachments: { id: string; filename: string; size: number; digest: string; type?: string; disposition?: "attachment" | "inline"; contentId?: string | null }[];
	/** Files that go as a download link, never read for the digest: rows of the draft, then files it references. */
	linkedAttachments: { id: string; filename: string; size: number }[];
	linkedReferences: { id: string; filename: string; size: number }[];
};
