-- A snooze keeps its time after it runs out and after the mail leaves the inbox, so
-- mail_expired_snoozes held every message ever snoozed and every inbox page scanned them all.
-- Index only mail that the primary inbox policy still shows. Mail that was archived, deleted,
-- filed or sorted away can return only through a write, and that write updates the index.
-- The name stays and the inbox query in src/lib/messages/mail-summaries.ts implies the
-- predicate, so code before and after this migration uses the index unchanged.
DROP INDEX IF EXISTS mail_expired_snoozes;
CREATE INDEX mail_expired_snoozes ON messages(mailbox_id,snoozed_until) WHERE snoozed_until IS NOT NULL
 AND direction = 'inbound' AND status = 'received' AND folder_id IS NULL
 AND category IN ('primary','invoices','orders','social');
