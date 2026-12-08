-- The recipient directory reads the latest sent messages of one user. Without this index it walked
-- every message of the user through messages_user_created_idx and opened each large row (bodies are
-- stored inline) to test the direction: 6.4 s on 74,000 messages, during which D1 answers nothing
-- else. Only outbound rows are indexed, with every column the directory reads.
CREATE INDEX IF NOT EXISTS messages_sent_recipients_idx ON messages(
 user_id, created_at DESC, status, mailbox_id, to_addr, cc_addr, bcc_addr
) WHERE direction = 'outbound';
