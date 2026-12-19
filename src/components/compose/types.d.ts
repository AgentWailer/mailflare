export type ComposeDraft = {
	id: string;
	mailboxId: string | null;
	fromAddr: string;
	toAddr: string;
	ccAddr?: string | null;
	bccAddr?: string | null;
	subject: string | null;
	textBody: string | null;
	htmlBody: string | null;
	inReplyTo?: string | null;
	references?: string | null;
	threadId?: string | null;
	/** Files already stored on the draft, e.g. carried over by Forward. */
	attachments?: ComposeStoredAttachment[];
	agent?: { revision: number; origin: "chat" | "auto" | "mcp"; scheduledAt: string | null } | null;
};

export type ComposeStoredAttachment = {
	id: string;
	/** The message holding the row: the draft (also for a referenced file). */
	messageId?: string;
	filename: string;
	size: number;
	type: string;
	disposition: "attachment" | "inline";
	/** A file the draft only references (a forward's linked file); it stays with the original message and goes as a link. */
	linked?: true;
	/** For a referenced file: the message that owns it. Downloads and previews go through this id, not the draft's. */
	sourceMessageId?: string;
};

/** Headers a reply draft carries so the sent message joins its conversation. */
export type ComposeThreading = {
	inReplyTo: string | null;
	references: string | null;
	threadId: string | null;
};

export type DraftResponse = {
	draft?: ComposeDraft;
	error?: string;
};

export type ComposeAttachment = {
	id: string;
	file: File;
};

/** "removing": cancelled, and waiting for the server to discard it. */
export type LargeUploadState = "uploading" | "done" | "failed" | "removing";

/** A file over the upload threshold, sent into the draft in parts as soon as it is added. */
export type LargeUpload = {
	id: string;
	file: File;
	/** 0 to 100. */
	progress: number;
	state: LargeUploadState;
	/** The stored attachment once the upload is finished. */
	attachment?: ComposeStoredAttachment;
	/** Why it failed, in the interface language. */
	error?: string;
};
