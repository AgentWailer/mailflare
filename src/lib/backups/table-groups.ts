// 0090 mail_count_members, mail_count_groups mail_inbox_heads and mail_inbox_sizes are derived on restore.
import type { BackupTableGroupId, DatabaseBackupTable } from "./types";

// backup_snapshot_objects/backup_snapshot_links are operational rescue indexes; see INTERNAL_TABLES in export.ts.

export const BACKUP_TABLE_GROUPS: { id: BackupTableGroupId; label: string; tables: DatabaseBackupTable[] }[] = [
	{ id: "accounts", label: "Accounts and mailboxes", tables: ["gmail_import_connections", "users", "domains", "mailboxes", "mailbox_access", "mailbox_aliases", "contacts", "api_keys", "mcp_oauth_grants", "mcp_key_mailboxes", "sessions", "password_reset_tokens", "mfa_recovery_codes", "login_challenges"] },
	{ id: "mail", label: "Mail and related data", tables: ["mbox_import_jobs", "mbox_import_issues", "message_bulk_jobs", "mbox_sorting_jobs", "gmail_import_jobs", "gmail_sent_sync", "gmail_sent_sync_issues", "folders", "messages", "message_labels", "drive_items", "drive_shares", "message_attachments", "shared_attachment_links", "shared_links", "shared_link_files", "message_linked_files", "outbound_jobs", "email_templates", "calendar_events", "booking_events", "auto_reply_deliveries", "spam_token_stats", "spam_reputation", "spam_feedback"] },
	{ id: "automation", label: "Routing and webhooks", tables: ["paperless_connections", "paperless_jobs", "routing_rules", "mailbox_sorting_settings", "mail_sorting_overrides", "mail_sorting_feedback", "mail_sorting_usage", "mail_content_audit_jobs", "mail_content_audit_issues", "webhooks", "webhook_deliveries"] },
	{ id: "assistant", label: "Assistant and AI usage", tables: ["mailbox_agent_settings", "agent_conversations", "agent_chat_messages", "agent_jobs", "agent_draft_metadata", "agent_send_approvals", "ai_usage"] },
	{ id: "system", label: "App settings and history", tables: ["audit_logs", "backup_settings", "backups", "app_settings", "license_settings"] },
];

export function getSelectedBackupTables(excludedGroups: BackupTableGroupId[]): Set<DatabaseBackupTable> {
	const excluded = new Set(excludedGroups);
	return new Set(BACKUP_TABLE_GROUPS.filter((group) => !excluded.has(group.id)).flatMap((group) => group.tables));
}

export function parseExcludedBackupTableGroups(value: string): BackupTableGroupId[] {
	try {
		const parsed: unknown = JSON.parse(value);
		if (!Array.isArray(parsed)) return [];
		const known = new Set(BACKUP_TABLE_GROUPS.map((group) => group.id));
		return parsed.filter((group): group is BackupTableGroupId => typeof group === "string" && known.has(group as BackupTableGroupId));
	} catch {
		return [];
	}
}
