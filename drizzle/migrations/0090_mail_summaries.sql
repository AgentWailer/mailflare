-- Rebuildable indexes. The original rows are authoritative, including on restore.
-- Keep expiry as a timestamp: snooze transitions do not require a scheduled write.
CREATE VIEW mail_count_input AS
SELECT m.id, m.mailbox_id,
 json_object('folder', m.folder_id, 'category', m.category, 'direction', m.direction,
  'status', m.status, 'read', m.read, 'starred', m.starred, 'snooze', m.snoozed_until,
  'owner', CASE WHEN m.status IN ('draft','template') THEN m.user_id END,
  'labels', (SELECT json_group_array(folder_id) FROM message_labels WHERE message_id = m.id)) AS bucket
FROM messages m WHERE m.mailbox_id IS NOT NULL;

-- Remember the previous contribution even when a label disappears by cascade.
CREATE TABLE mail_count_members (
 id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL, bucket TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE mail_count_groups (
 mailbox_id TEXT NOT NULL, bucket TEXT NOT NULL, total INTEGER NOT NULL,
 PRIMARY KEY (mailbox_id, bucket)
) WITHOUT ROWID;
INSERT INTO mail_count_members SELECT * FROM mail_count_input;
INSERT INTO mail_count_groups SELECT mailbox_id, bucket, count(*) FROM mail_count_members GROUP BY mailbox_id, bucket;

CREATE TRIGGER mail_count_add AFTER INSERT ON mail_count_members BEGIN
 INSERT INTO mail_count_groups VALUES (NEW.mailbox_id, NEW.bucket, 1)
 ON CONFLICT(mailbox_id,bucket) DO UPDATE SET total = total + 1;
END;
CREATE TRIGGER mail_count_subtract AFTER DELETE ON mail_count_members BEGIN
 UPDATE mail_count_groups SET total = total - 1 WHERE mailbox_id = OLD.mailbox_id AND bucket = OLD.bucket;
 DELETE FROM mail_count_groups WHERE mailbox_id = OLD.mailbox_id AND bucket = OLD.bucket AND total = 0;
END;

CREATE TRIGGER mail_count_insert AFTER INSERT ON messages WHEN NEW.mailbox_id IS NOT NULL BEGIN
 INSERT INTO mail_count_members SELECT * FROM mail_count_input WHERE id = NEW.id;
END;
CREATE TRIGGER mail_count_delete AFTER DELETE ON messages BEGIN
 DELETE FROM mail_count_members WHERE id = OLD.id;
END;
CREATE TRIGGER mail_count_change AFTER UPDATE OF id, mailbox_id, user_id, folder_id, category, direction, status, read, starred, snoozed_until ON messages BEGIN
 DELETE FROM mail_count_members WHERE id = OLD.id;
 INSERT INTO mail_count_members SELECT * FROM mail_count_input WHERE id = NEW.id;
END;
CREATE TRIGGER mail_count_label_add AFTER INSERT ON message_labels BEGIN
 DELETE FROM mail_count_members WHERE id = NEW.message_id;
 INSERT INTO mail_count_members SELECT * FROM mail_count_input WHERE id = NEW.message_id;
END;
CREATE TRIGGER mail_count_label_remove AFTER DELETE ON message_labels BEGIN
 DELETE FROM mail_count_members WHERE id = OLD.message_id;
 INSERT INTO mail_count_members SELECT * FROM mail_count_input WHERE id = OLD.message_id;
END;
CREATE TRIGGER mail_count_label_change AFTER UPDATE OF message_id, folder_id ON message_labels BEGIN
 DELETE FROM mail_count_members WHERE id IN (OLD.message_id, NEW.message_id);
 INSERT INTO mail_count_members SELECT * FROM mail_count_input WHERE id IN (OLD.message_id, NEW.message_id);
END;

-- Match the unfiltered primary inbox. Other policies use the general query.
-- Even when a whole thread is archived or deleted, finding its next visible
-- member must not repeatedly walk the already archived part of the thread.
CREATE INDEX mail_inbox_members ON messages(mailbox_id,coalesce(thread_id,id),created_at DESC,id DESC)
 WHERE mailbox_id IS NOT NULL AND direction = 'inbound' AND status = 'received'
 AND category IN ('primary','invoices','orders','social') AND folder_id IS NULL AND snoozed_until IS NULL;
CREATE VIEW mail_inbox_candidates AS
SELECT mailbox_id, coalesce(thread_id,id) AS thread_key, id, created_at
FROM messages INDEXED BY mail_inbox_members WHERE mailbox_id IS NOT NULL AND direction = 'inbound' AND status = 'received'
 AND category IN ('primary','invoices','orders','social') AND folder_id IS NULL AND snoozed_until IS NULL;
CREATE TABLE mail_inbox_heads (
 mailbox_id TEXT NOT NULL, thread_key TEXT NOT NULL, id TEXT NOT NULL, created_at INTEGER NOT NULL,
 PRIMARY KEY (mailbox_id,thread_key)
) WITHOUT ROWID;
CREATE INDEX mail_inbox_page ON mail_inbox_heads(mailbox_id, created_at DESC, id DESC);
CREATE INDEX mail_expired_snoozes ON messages(mailbox_id,snoozed_until) WHERE snoozed_until IS NOT NULL;
CREATE VIEW mail_inbox_initial AS
 SELECT mailbox_id,thread_key,id,created_at FROM (
  SELECT *,row_number() OVER (PARTITION BY mailbox_id,thread_key ORDER BY created_at DESC,id DESC) AS position
  FROM mail_inbox_candidates
 ) WHERE position = 1;
INSERT INTO mail_inbox_heads SELECT * FROM mail_inbox_initial;

CREATE TRIGGER mail_inbox_insert AFTER INSERT ON messages BEGIN
 INSERT INTO mail_inbox_heads SELECT NEW.mailbox_id, coalesce(NEW.thread_id,NEW.id), NEW.id, NEW.created_at
 WHERE NEW.mailbox_id IS NOT NULL AND NEW.direction = 'inbound' AND NEW.status = 'received'
 AND NEW.category IN ('primary','invoices','orders','social') AND NEW.folder_id IS NULL AND NEW.snoozed_until IS NULL
 ON CONFLICT(mailbox_id,thread_key) DO UPDATE SET id = excluded.id, created_at = excluded.created_at
 WHERE (excluded.created_at,excluded.id) > (mail_inbox_heads.created_at,mail_inbox_heads.id);
END;
CREATE TRIGGER mail_inbox_delete AFTER DELETE ON messages
WHEN EXISTS (SELECT 1 FROM mail_inbox_heads WHERE mailbox_id = OLD.mailbox_id AND thread_key = coalesce(OLD.thread_id,OLD.id) AND id = OLD.id) BEGIN
 DELETE FROM mail_inbox_heads WHERE mailbox_id = OLD.mailbox_id AND thread_key = coalesce(OLD.thread_id,OLD.id);
 INSERT INTO mail_inbox_heads SELECT * FROM mail_inbox_candidates
 WHERE mailbox_id = OLD.mailbox_id AND thread_key = coalesce(OLD.thread_id,OLD.id)
 ORDER BY created_at DESC,id DESC LIMIT 1;
END;
CREATE TRIGGER mail_inbox_change AFTER UPDATE OF id, mailbox_id, thread_id, created_at, direction, status, category, folder_id, snoozed_until ON messages BEGIN
 DELETE FROM mail_inbox_heads WHERE mailbox_id = OLD.mailbox_id AND thread_key = coalesce(OLD.thread_id,OLD.id) AND id = OLD.id;
 INSERT INTO mail_inbox_heads SELECT * FROM mail_inbox_candidates
 WHERE mailbox_id = OLD.mailbox_id AND thread_key = coalesce(OLD.thread_id,OLD.id)
 AND NOT EXISTS (SELECT 1 FROM mail_inbox_heads WHERE mailbox_id = OLD.mailbox_id AND thread_key = coalesce(OLD.thread_id,OLD.id))
 ORDER BY created_at DESC,id DESC LIMIT 1;
 INSERT INTO mail_inbox_heads SELECT NEW.mailbox_id, coalesce(NEW.thread_id,NEW.id), NEW.id, NEW.created_at
 WHERE NEW.mailbox_id IS NOT NULL AND NEW.direction = 'inbound' AND NEW.status = 'received'
 AND NEW.category IN ('primary','invoices','orders','social') AND NEW.folder_id IS NULL AND NEW.snoozed_until IS NULL
 ON CONFLICT(mailbox_id,thread_key) DO UPDATE SET id = excluded.id, created_at = excluded.created_at
 WHERE (excluded.created_at,excluded.id) > (mail_inbox_heads.created_at,mail_inbox_heads.id);
END;

-- Exact totals without walking every thread for each cursor page.
CREATE TABLE mail_inbox_sizes (mailbox_id TEXT PRIMARY KEY, total INTEGER NOT NULL) WITHOUT ROWID;
INSERT INTO mail_inbox_sizes SELECT mailbox_id,count(*) FROM mail_inbox_heads GROUP BY mailbox_id;
CREATE TRIGGER mail_inbox_increment AFTER INSERT ON mail_inbox_heads BEGIN
 INSERT INTO mail_inbox_sizes VALUES (NEW.mailbox_id,1)
 ON CONFLICT(mailbox_id) DO UPDATE SET total = total + 1;
END;
CREATE TRIGGER mail_inbox_decrement AFTER DELETE ON mail_inbox_heads BEGIN
 UPDATE mail_inbox_sizes SET total = total - 1 WHERE mailbox_id = OLD.mailbox_id;
 DELETE FROM mail_inbox_sizes WHERE mailbox_id = OLD.mailbox_id AND total = 0;
END;
