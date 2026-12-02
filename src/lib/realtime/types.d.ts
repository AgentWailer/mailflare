export interface NewMessageNotification {
	silent?: boolean;
	from: string;
	fromName: string | null;
	mailboxId: string;
	messageId: string;
	subject: string | null;
	type: "new_message";
}

export interface AgentDraftNotification {
	mailboxId: string;
	draftId: string;
	type: "agent_draft";
}

export interface MailboxRevisionRow {
	mailbox_id: string;
	revision: number;
	permission: string;
}

export interface RevisionPing {
	type: "ping";
	revision: string | null;
}

export interface RevisionNotification {
	type: "revision";
	revision: string;
	changed: boolean;
}

export interface RealtimeNotificationRequest {
	userIds: string[];
	payload: NewMessageNotification | AgentDraftNotification;
}

/** What a hub keeps on each socket: whose it is and the session that opened it. */
export interface RealtimeSocketAttachment {
	userId: string;
	sessionId: string;
}
