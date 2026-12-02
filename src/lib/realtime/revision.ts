import type { MailboxRevisionRow } from "./types";

/** Covers every mailbox visible to a user, including shared mailboxes. */
export async function getUserMailRevision(env: CloudflareEnv, userId: string): Promise<string> {
	const result = await env.DB.prepare(`
		SELECT m.id AS mailbox_id, COALESCE(r.revision, 0) AS revision, 'owner' AS permission
		FROM mailboxes m
		LEFT JOIN jmap_mailbox_revisions r ON r.mailbox_id = m.id
		WHERE m.user_id = ? AND m.disabled = 0
		UNION
		SELECT m.id AS mailbox_id, COALESCE(r.revision, 0) AS revision, a.permission AS permission
		FROM mailbox_access a
		JOIN mailboxes m ON m.id = a.mailbox_id
		LEFT JOIN jmap_mailbox_revisions r ON r.mailbox_id = m.id
		WHERE a.user_id = ? AND m.type = 'shared' AND m.disabled = 0
		ORDER BY mailbox_id, permission
	`).bind(userId, userId).all<MailboxRevisionRow>();
	return JSON.stringify(result.results.map((row) => [row.mailbox_id, row.revision, row.permission]));
}

/**
 * The sessions of an enabled account that may still hold a realtime socket. A socket whose session
 * is not among them (signed out, revoked, expired, account disabled) gets nothing more.
 */
export async function getLiveSessionIds(env: CloudflareEnv, userId: string): Promise<Set<string>> {
	const result = await env.DB.prepare(`
		SELECT s.id AS id
		FROM sessions s
		JOIN users u ON u.id = s.user_id
		WHERE s.user_id = ? AND s.expires_at > ? AND u.disabled = 0
	`).bind(userId, Math.floor(Date.now() / 1000)).all<{ id: string }>();
	return new Set(result.results.map((row) => row.id));
}
