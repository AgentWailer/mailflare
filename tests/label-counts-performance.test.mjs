// Label counts of GET /api/messages/counts come from the same pass over the mailbox as the folder
// counts (grouped by the message's label set) instead of a second join over message_labels and
// folders. The old query is kept here as the reference: results must not change, and the rows the
// endpoint reads (measured with Miniflare's D1, which counts like production D1) must drop.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { build } from "esbuild";
import { readFileSync, cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { and, count, eq, inArray } from "drizzle-orm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-label-counts-"));
after(() => rmSync(directory, { recursive: true, force: true }));
writeFileSync(join(directory, "headers.mjs"), "export async function cookies() { return { get: () => undefined }; }");
await build({
	stdin: {
		contents: `
			export { exportDatabaseRecords, restoreDatabaseRecords } from "./src/lib/backups/export.ts";
			export { inboxPage } from "./src/lib/messages/mail-summaries.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { getDb } from "./src/db/index.ts";
			export { messages } from "./src/db/schema/index.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { draftsVisibleTo } from "./src/lib/email/draft-access.ts";
			export { listAccessibleMailboxIds } from "./src/lib/mailboxes/access.ts";
			export { buildMessageCounts } from "./src/app/api/messages/counts/utils.ts";
			export { GET as counts } from "./src/app/api/messages/counts/route.ts";
		`,
		resolveDir: root,
		sourcefile: "label-counts-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	packages: "external",
	tsconfig: join(root, "tsconfig.json"),
	alias: { "next/headers": join(directory, "headers.mjs"), "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const app = await import(pathToFileURL(join(directory, "entry.mjs")).href);

// The label query this change replaces, verbatim apart from the scope (`messages.mailbox_id = ?`,
// `in (...)` or `messages.user_id = ?`) and the draft filter's user id.
const OLD_LABEL_SQL = (scope) => `select "message_labels"."folder_id" as id, count(*) as total, sum(case when "messages"."direction"='inbound' and "messages"."read"=0 then 1 else 0 end) as unread from "messages" indexed by messages_counts_cover_idx cross join "message_labels" cross join "folders" where (${scope} and ("messages"."status" NOT IN ('draft', 'template') OR EXISTS (SELECT 1 FROM "messages" "own" WHERE "own"."id" = "messages"."id" AND "own"."user_id" = ?)) and "message_labels"."message_id" = "messages"."id" and "folders"."id" = "message_labels"."folder_id" and "folders"."mailbox_id" = "messages"."mailbox_id" and "messages"."status" not in ('spam', 'trash', 'template')) group by "message_labels"."folder_id"`;
// The folder counts query before this change (without the label set column).
const OLD_ROWS_SQL = (scope) => `select "mailbox_id", "folder_id", "category", "direction", "status", "read", "starred", "snoozed_until", count(*) from "messages" where (${scope} and ("messages"."status" NOT IN ('draft', 'template') OR EXISTS (SELECT 1 FROM "messages" "own" WHERE "own"."id" = "messages"."id" AND "own"."user_id" = ?))) group by "messages"."mailbox_id", "messages"."folder_id", "messages"."category", "messages"."direction", "messages"."status", "messages"."read", "messages"."starred", "messages"."snoozed_until"`;

const previous = join(directory, "before-summaries");
cpSync(join(root, "drizzle/migrations"), previous, { recursive: true, filter: path => !path.endsWith(".sql") || basename(path) < "0090" });

async function database(t, migrations = join(root, "drizzle/migrations")) {
	const DB = new app.SqliteDatabase(":memory:");
	t.after(() => { DB.db.close(); delete globalThis.__mailflareNodeEnv; });
	await app.applyMigrations(DB, migrations);
	const env = { DB, MAILFLARE_RUNTIME: "node" };
	globalThis.__mailflareNodeEnv = env;
	const statements = [];
	const prepare = DB.prepare.bind(DB);
	DB.prepare = (sql) => {
		const statement = prepare(sql);
		const bind = statement.bind.bind(statement);
		statement.bind = (...values) => { statements.push({ sql, values }); return bind(...values); };
		return statement;
	};
	return { DB, env, db: app.getDb(env), statements };
}

async function compareWithReference(f, userId, mailboxId) {
	const user = f.DB.db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
	const token = await app.createSession(f.env, userId);
	const response = await app.counts(new Request(`https://mailflare.test/api/messages/counts${mailboxId ? `?mailboxId=${mailboxId}` : ""}`, { headers: { Authorization: `Bearer ${token}` } }));
	assert.equal(response.status, 200, `${userId} ${mailboxId ?? "all"}`);
	const counts = (await response.json()).counts;

	const sessionUser = { id: user.id, email: user.email, role: user.role };
	const ids = mailboxId ? [mailboxId] : await app.listAccessibleMailboxIds(f.db, sessionUser);
	const messageScope = ids.length ? (ids.length === 1 && mailboxId ? eq(app.messages.mailboxId, mailboxId) : inArray(app.messages.mailboxId, ids)) : eq(app.messages.userId, userId);
	const scopeSql = ids.length ? `"messages"."mailbox_id" in (${ids.map(() => "?").join(",")})` : `"messages"."user_id" = ?`;
	const scopeParams = ids.length ? ids : [userId];
	const oldLabels = f.DB.db.prepare(OLD_LABEL_SQL(scopeSql)).all(...scopeParams, userId);
	const expectedLabels = Object.fromEntries(oldLabels.map((row) => [row.id, { total: row.total, unread: row.unread }]));
	const m = app.messages;
	const oldRows = await f.db.select({ mailboxId: m.mailboxId, folderId: m.folderId, category: m.category, direction: m.direction, status: m.status, read: m.read, starred: m.starred, snoozedUntil: m.snoozedUntil, total: count() })
		.from(m).where(and(messageScope, app.draftsVisibleTo(userId)))
		.groupBy(m.mailboxId, m.folderId, m.category, m.direction, m.status, m.read, m.starred, m.snoozedUntil);
	const expected = app.buildMessageCounts(oldRows);
	expected.customFolders = expectedLabels;
	assert.deepEqual(counts, { ...expected, folders: { ...expected.folders, scheduled: counts.folders.scheduled } }, `${userId} ${mailboxId ?? "all"}`);
	assert.deepEqual(Object.keys(counts.customFolders), Object.keys(expectedLabels), "labels in folder id order");
	return counts;
}

test("label and folder counts equal the former join for every scope, status and draft rule", async (t) => {
	const f = await database(t);
	const now = Math.floor(Date.now() / 1000);
	f.DB.db.exec(`
		INSERT INTO users (id,email,password_hash,name,role,created_at) VALUES
			('owner','owner@example.test','hash','Owner','admin',1),
			('reader','reader@example.test','hash','Reader','user',1),
			('writer','writer@example.test','hash','Writer','user',1),
			('stranger','stranger@example.test','hash','Stranger','user',1),
			('former','former@example.test','hash','Former','user',1);
		INSERT INTO domains (id,user_id,hostname,zone_id,status,created_at) VALUES ('dom','owner','example.test','manual','active',1);
		INSERT INTO mailboxes (id,user_id,domain_id,local_part,type,created_at) VALUES
			('box','owner','dom','team','shared',1),('second','owner','dom','second','personal',1),('other','stranger','dom','other','personal',1);
		INSERT INTO mailbox_access (id,mailbox_id,user_id,permission,created_at) VALUES
			('a1','box','reader','read_only',1),('a2','box','writer','send_on_behalf',1);
		INSERT INTO folders (id,user_id,mailbox_id,name,created_at) VALUES
			('work','owner','box','Work',1),('personal','owner','box','Personal',1),('work-child','owner','box','Work/Child',1),
			('empty','owner','box','Empty',1),('second-label','owner','second','Second',1),('foreign','stranger','other','Foreign',1);
		INSERT INTO messages (id,user_id,mailbox_id,direction,from_addr,to_addr,status,read,category,snoozed_until,thread_id,folder_id,created_at) VALUES
			('unread-two','owner','box','inbound','a@x.test','team@example.test','received',0,'primary',NULL,'t1',NULL,${now}),
			('read-work','owner','box','inbound','a@x.test','team@example.test','received',1,'primary',NULL,'t1',NULL,${now}),
			('archived-unread','owner','box','inbound','a@x.test','team@example.test','archived',0,'primary',NULL,'t1',NULL,${now}),
			('archived-read','owner','box','inbound','a@x.test','team@example.test','archived',1,'promotions',NULL,'t2',NULL,${now}),
			('spam','owner','box','inbound','s@x.test','team@example.test','spam',0,'primary',NULL,NULL,NULL,${now}),
			('trash','owner','box','inbound','a@x.test','team@example.test','trash',0,'primary',NULL,NULL,NULL,${now}),
			('own-draft','owner','box','outbound','team@example.test','b@x.test','draft',1,'primary',NULL,'t1',NULL,${now}),
			('writer-draft','writer','box','outbound','team@example.test','b@x.test','draft',1,'primary',NULL,NULL,NULL,${now}),
			('writer-draft-unread','writer','box','inbound','team@example.test','b@x.test','draft',0,'primary',NULL,NULL,NULL,${now}),
			('template','owner','box','outbound','team@example.test','','template',1,'primary',NULL,NULL,NULL,${now}),
			('sent','owner','box','outbound','team@example.test','b@x.test','sent',1,'primary',NULL,'t2',NULL,${now}),
			('sent-unread','owner','box','outbound','team@example.test','b@x.test','sent',0,'primary',NULL,NULL,NULL,${now}),
			('queued','owner','box','outbound','team@example.test','b@x.test','queued',1,'primary',NULL,NULL,NULL,${now}),
			('snoozed','owner','box','inbound','a@x.test','team@example.test','received',0,'primary',${now + 86400},'t3',NULL,${now}),
			('social','owner','box','inbound','a@x.test','team@example.test','received',0,'social',NULL,NULL,NULL,${now}),
			('filed','owner','box','inbound','a@x.test','team@example.test','received',0,'primary',NULL,NULL,'work',${now}),
			('starred','owner','box','inbound','a@x.test','team@example.test','received',0,'primary',NULL,NULL,NULL,${now}),
			('cross-label','owner','box','inbound','a@x.test','team@example.test','received',0,'primary',NULL,NULL,NULL,${now}),
			('unlabelled','owner','box','inbound','a@x.test','team@example.test','received',0,'primary',NULL,NULL,NULL,${now}),
			('second-mail','owner','second','inbound','a@x.test','second@example.test','received',0,'primary',NULL,NULL,NULL,${now}),
			('foreign-mail','stranger','other','inbound','a@x.test','other@example.test','received',0,'primary',NULL,NULL,NULL,${now}),
			('former-draft','former','box','outbound','team@example.test','b@x.test','draft',1,'primary',NULL,NULL,NULL,${now}),
			('former-mail','former','box','inbound','a@x.test','team@example.test','archived',0,'primary',NULL,NULL,NULL,${now});
		UPDATE messages SET starred=1 WHERE id IN ('starred','archived-read');
		INSERT INTO outbound_jobs (id,user_id,message_id,status,payload,scheduled_at,created_at,updated_at) VALUES ('job','owner','queued','queued','{}',${now + 3600},1,1);
		INSERT OR IGNORE INTO message_labels (message_id,folder_id) VALUES
			('unread-two','work'),('unread-two','personal'),('read-work','work'),('archived-unread','work'),('archived-unread','work-child'),
			('archived-read','personal'),('spam','work'),('trash','personal'),('own-draft','work'),('writer-draft','work'),
			('writer-draft-unread','personal'),('template','personal'),('sent','work'),('sent-unread','work'),('queued','personal'),
			('snoozed','work'),('social','personal'),('starred','work-child'),
			-- Labels whose folder belongs to another mailbox never count, in either direction.
			('cross-label','foreign'),('cross-label','second-label'),('foreign-mail','work'),('foreign-mail','foreign'),
			('second-mail','second-label'),('second-mail','work'),('former-draft','work'),('former-mail','personal');
	`);

	const owner = await compareWithReference(f, "owner", "box");
	// A guard against comparing two empty answers: the cases above are really counted.
	assert.deepEqual(owner.customFolders, {
		personal: { total: 5, unread: 3 },
		work: { total: 8, unread: 4 },
		"work-child": { total: 2, unread: 2 },
	});
	assert.equal(owner.folders.scheduled.total, 1);
	await compareWithReference(f, "owner", null);
	await compareWithReference(f, "owner", "second");
	await compareWithReference(f, "reader", "box");
	await compareWithReference(f, "reader", null);
	const writer = await compareWithReference(f, "writer", "box");
	assert.deepEqual(writer.customFolders.personal, { total: 6, unread: 4 }, "the writer's own unread draft counts for the writer");
	await compareWithReference(f, "stranger", null);
	await compareWithReference(f, "stranger", "other");
	// No mailbox access left: the counts fall back to the messages this user wrote.
	const former = await compareWithReference(f, "former", null);
	assert.deepEqual(former.customFolders, { personal: { total: 1, unread: 1 }, work: { total: 1, unread: 0 } });
});

/** Messages, labels and folders shaped like the live installation (2026-12-02: 73,774 messages in one
 * mailbox, 94 % archived and read, 105,345 labels on 64,646 of them, 23 folders, a few hundred
 * distinct combinations of folder, status and label set). */
const LIVE_SHAPE_MESSAGES = 60_000;
const LIVE_SHAPE_SQL = `
	INSERT INTO users (id,email,password_hash,name,role,created_at) VALUES ('owner','owner@example.test','hash','Owner','admin',1);
	INSERT INTO domains (id,user_id,hostname,zone_id,status,created_at) VALUES ('dom','owner','example.test','manual','active',1);
	INSERT INTO mailboxes (id,user_id,domain_id,local_part,type,created_at) VALUES ('box','owner','dom','owner','personal',1),('empty','owner','dom','empty','personal',1);
	WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 22)
	INSERT INTO folders (id,user_id,mailbox_id,name,created_at) SELECT printf('label-%02d', i), 'owner', 'box', printf('Label %02d', i), 1 FROM n;
	WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${LIVE_SHAPE_MESSAGES - 1})
	INSERT INTO messages (id,user_id,mailbox_id,direction,from_addr,to_addr,status,read,category,thread_id,created_at)
	SELECT printf('message-%06d', i), 'owner', 'box',
		CASE WHEN i % 100 < 5 THEN 'outbound' ELSE 'inbound' END, 'sender@example.test', 'owner@example.test',
		CASE WHEN i % 100 = 0 THEN 'draft' WHEN i % 100 < 5 THEN 'sent' WHEN i % 100 < 7 THEN 'received' WHEN i % 997 = 7 THEN 'trash' ELSE 'archived' END,
		CASE WHEN i % 100 IN (5, 6) OR i % 1000 = 8 THEN 0 ELSE 1 END,
		CASE WHEN i % 7 = 0 THEN 'promotions' ELSE 'primary' END, printf('thread-%06d', i / 3), 1700000000 + i
	FROM n;
	WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${LIVE_SHAPE_MESSAGES - 1})
	INSERT OR IGNORE INTO message_labels (message_id,folder_id)
	SELECT printf('message-%06d', i), printf('label-%02d', i % 23) FROM n WHERE i % 8 < 7
	UNION ALL SELECT printf('message-%06d', i), printf('label-%02d', (i % 23 + 5) % 23) FROM n WHERE i % 8 < 5
	UNION ALL SELECT printf('message-%06d', i), printf('label-%02d', (i % 23 + 11) % 23) FROM n WHERE i % 8 < 1;
`;

// Exercise the pre-migration fallback independently of the materialized path.
async function liveShapedCall(t) {
	const f = await database(t, previous);
	f.DB.db.exec("PRAGMA foreign_keys = OFF");
	f.DB.db.exec(LIVE_SHAPE_SQL);
	f.DB.db.exec("PRAGMA foreign_keys = ON");
	const token = await app.createSession(f.env, "owner");
	f.statements.length = 0;
	const started = performance.now();
	const response = await app.counts(new Request("https://mailflare.test/api/messages/counts?mailboxId=box", { headers: { Authorization: `Bearer ${token}` } }));
	const elapsed = performance.now() - started;
	assert.equal(response.status, 200);
	const counted = f.statements.filter(({ sql }) => /from "(messages|folders)"/.test(sql) && !/"sessions"|"mailbox_access"|"mailboxes"/.test(sql));
	return { f, counts: (await response.json()).counts, counted, elapsed };
}

function plan(DB, { sql, values }) {
	return DB.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values).map((row) => row.detail).join("\n");
}

test("on a live-shaped mailbox the counts read messages once and never look up folders per label", async (t) => {
	const { f, counts, counted, elapsed } = await liveShapedCall(t);
	const labelRows = f.DB.db.prepare("SELECT count(*) n FROM message_labels").get().n;
	assert.ok(labelRows > 1.4 * LIVE_SHAPE_MESSAGES, `fixture has ${labelRows} labels`);
	const rows = counted.find(({ sql }) => sql.includes("json_group_array"));
	assert.ok(rows, "the folder counts carry the label set");
	const rowsPlan = plan(f.DB, rows);
	assert.match(rowsPlan, /SEARCH messages USING COVERING INDEX messages_counts_cover_idx \(mailbox_id=\?\)/, rowsPlan);
	assert.match(rowsPlan, /SEARCH message_labels USING COVERING INDEX message_labels_unique \(message_id=\?\)/, rowsPlan);
	for (const statement of counted) {
		const details = plan(f.DB, statement);
		assert.ok(!/SCAN messages\b/.test(details), details);
		assert.ok(!/message_labels_folder_idx|SCAN message_labels/.test(details), details);
		assert.ok(!(/messages/.test(statement.sql) && /SEARCH folders/.test(details)), `no folder lookup per message or label: ${details}`);
	}
	// The former label query, for the same mailbox, gives the same answer.
	const old = f.DB.db.prepare(OLD_LABEL_SQL(`"messages"."mailbox_id" = ?`)).all("box", "owner");
	assert.deepEqual(counts.customFolders, Object.fromEntries(old.map((row) => [row.id, { total: row.total, unread: row.unread }])));
	const time = (statements) => {
		const started = performance.now();
		for (let run = 0; run < 3; run++) for (const { sql, values } of statements) f.DB.db.prepare(sql).all(...values);
		return ((performance.now() - started) / 3).toFixed(0);
	};
	const scope = `"messages"."mailbox_id" = ?`;
	const before = time([{ sql: OLD_ROWS_SQL(scope), values: ["box", "owner"] }, { sql: OLD_LABEL_SQL(scope), values: ["box", "owner"] }]);
	t.diagnostic(`SQLite time of the count queries: before ${before} ms, after ${time(counted)} ms (whole first request ${elapsed.toFixed(0)} ms)`);
});

test("rows read per call, measured with Miniflare's D1, drop to the folder pass plus one label lookup per message", async (t) => {
	const { f, counted } = await liveShapedCall(t);
	const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
	const options = { name: "label-counts", modules: true, script: "export default { fetch() { return new Response('ok'); } };", d1Databases: ["DB"], compatibilityDate: "2026-05-20" };
	const mf = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(options) : options);
	t.after(() => mf.dispose());
	const d1 = await mf.getD1Database("DB");
	// The tables the count statements touch, as the migrations left them (no triggers, no search index).
	const tables = ["users", "domains", "mailboxes", "folders", "messages", "message_labels", "outbound_jobs"];
	const schema = f.DB.db.prepare(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table','index') AND tbl_name IN (${tables.map(() => "?").join(",")}) ORDER BY type DESC, rowid`).all(...tables);
	const ddl = schema.map((row) => row.sql);
	// Tables referenced by foreign keys of those tables are created empty so D1 accepts the inserts.
	const referenced = new Set(tables.flatMap((table) => f.DB.db.prepare(`PRAGMA foreign_key_list(${table})`).all().map((key) => key.table)));
	for (const table of referenced) if (!tables.includes(table)) ddl.unshift(f.DB.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table).sql);
	await d1.batch(ddl.map((sql) => d1.prepare(sql)));
	for (const statement of LIVE_SHAPE_SQL.split(";").map((sql) => sql.trim()).filter(Boolean)) await d1.prepare(statement).run();

	const read = async (statements) => {
		let total = 0;
		for (const { sql, values } of statements) total += (await d1.prepare(sql).bind(...values).all()).meta.rows_read;
		return total;
	};
	const scope = `"messages"."mailbox_id" = ?`;
	const scheduled = counted.find(({ sql }) => sql.includes("outbound_jobs"));
	const oldRowsRead = await read([{ sql: OLD_ROWS_SQL(scope), values: ["box", "owner"] }]);
	const oldLabelsRead = await read([{ sql: OLD_LABEL_SQL(scope), values: ["box", "owner"] }]);
	const oldTotal = oldRowsRead + oldLabelsRead + await read([scheduled]);
	const newTotal = await read(counted);
	const messages = LIVE_SHAPE_MESSAGES;
	const labels = f.DB.db.prepare("SELECT count(*) n FROM message_labels").get().n;
	const labelled = f.DB.db.prepare("SELECT count(DISTINCT message_id) n FROM message_labels").get().n;
	t.diagnostic(`rows read per call: before ${oldTotal} (folder counts ${oldRowsRead}, labels ${oldLabelsRead}), after ${newTotal}; ${messages} messages, ${labels} labels on ${labelled} messages`);
	// After: the pass over the mailbox's index, the label rows of each labelled message plus the row
	// that ends its range, and the sort of the grouped rows; the folders and the scheduled count are tiny.
	assert.ok(newTotal <= 2.05 * messages + labels + labelled, `after: ${newTotal}`);
	assert.ok(newTotal < 0.6 * oldTotal, `before ${oldTotal}, after ${newTotal}`);
	// Apply the same bundled statements on D1 after seeding the old schema.
	const migration = JSON.parse(readFileSync(join(root, "src/lib/migrations/bundle.json"), "utf8"))
		.migrations.find(entry => entry.name === "0090_mail_summaries.sql");
	await d1.batch(migration.statements.map(statement => d1.prepare(statement)));
	await app.applyMigrations(f.DB, join(root, "drizzle/migrations"));
	f.statements.length = 0;
	await compareWithReference(f, "owner", "box");
	const summaries = f.statements.find(({sql}) => sql.includes("from mail_count_groups"));
	assert.ok(summaries);
	const afterMigration = await read([summaries, scheduled, ...counted.filter(({sql}) => sql.includes('from "folders"'))]);
	t.diagnostic(`0090 reads ${afterMigration} rows including scheduled mail and labels`);
	assert.ok(afterMigration < newTotal / 10);
	f.statements.length = 0;
	const params = new URLSearchParams("mailboxId=box&direction=inbound&status=received&group=thread");
	const page = await app.inboxPage(f.db, params, 25, 0);
	assert.equal(page.ids.length, 25);
	const expectedHeads = f.DB.db.prepare("SELECT id FROM mail_inbox_initial ORDER BY created_at DESC,id DESC").all();
	assert.deepEqual(page.ids, expectedHeads.slice(0, 25).map(row => row.id));
	assert.equal(page.total, expectedHeads.length);
	const firstReads = await read(f.statements);
	t.diagnostic(`D1 reads ${firstReads} rows to select 25 of ${page.total} inbox threads including the exact total`);
	assert.ok(firstReads < 120, f.statements.map(statement => plan(f.DB,statement)).join("\n"));
	f.statements.length = 0;
	const last = expectedHeads[300].id;
	const createdAt = f.DB.db.prepare("SELECT created_at FROM messages WHERE id=?").get(last).created_at;
	const next = await app.inboxPage(f.db, params, 25, 301, {createdAt,id:last});
	assert.deepEqual(next.ids, expectedHeads.slice(301,326).map(row => row.id));
	const nextReads = await read(f.statements);
	t.diagnostic(`D1 reads ${nextReads} rows using the cursor after 301 threads`);
	assert.ok(nextReads < 120, f.statements.map(statement => plan(f.DB,statement)).join("\n"));
	await d1.prepare("UPDATE messages SET read=1 WHERE id='message-000005'").run();
	assert.equal((await d1.prepare("SELECT sum(total) n FROM mail_count_groups").first()).n, messages);
	// Moving a long archived thread must not scan it once per member.
	await d1.prepare("UPDATE messages SET thread_id='long', status='archived' WHERE rowid <= 1000").run();
	const moved = await d1.prepare("UPDATE messages SET status='trash' WHERE rowid <= 1000").run();
	t.diagnostic(`D1 reads ${moved.meta.rows_read} rows for a 1,000-message archive-to-trash change`);
	assert.ok(moved.meta.rows_read < 100_000);


});

test("0090 backfills existing mail and rebuilds summaries after legacy restore and subsequent writes", async t => {
	const f = await database(t, previous);
	const sql = f.DB.db;
	sql.exec(`
		INSERT INTO users (id,email,password_hash,name,role,created_at) VALUES ('owner','owner@example.test','hash','Owner','admin',1);
		INSERT INTO domains (id,user_id,hostname,zone_id,status,created_at) VALUES ('dom','owner','example.test','manual','active',1);
		INSERT INTO mailboxes (id,user_id,domain_id,local_part,type,created_at) VALUES
			('box','owner','dom','owner','personal',1),('other','owner','dom','other','personal',1);
		INSERT INTO folders (id,user_id,mailbox_id,name,created_at) VALUES
			('work','owner','box','Work',1), ('home','owner','box','Home',1);
		INSERT INTO messages (id,user_id,mailbox_id,direction,from_addr,to_addr,status,category,thread_id,created_at) VALUES
			('a','owner','box','inbound','a','b','received','primary','t',9),
			('b','owner','box','inbound','a','b','received','orders','t',9),
			('c','owner','box','inbound','a','b','received','social',NULL,8),
			('d','owner','box','inbound','a','b','received','promotions',NULL,11);
		INSERT INTO message_labels (message_id,folder_id) VALUES ('b','work');
	`);
	const params = new URLSearchParams("mailboxId=box&direction=inbound&status=received&category=primary&group=thread");
	const page = (cursor, offset = 0) => app.inboxPage(f.db, params, 25, offset, cursor);
	assert.equal(await page(), null);
	const before = await app.exportDatabaseRecords(f.DB);
	await app.restoreDatabaseRecords(f.DB, before.buffer);
	await app.applyMigrations(f.DB, join(root, "drizzle/migrations"));
	const check = async () => {
		const actual = sql.prepare("SELECT * FROM mail_count_groups ORDER BY mailbox_id,bucket").all();
		const expected = sql.prepare("SELECT mailbox_id,bucket,count(*) total FROM mail_count_input GROUP BY mailbox_id,bucket ORDER BY mailbox_id,bucket").all();
		assert.deepEqual(actual, expected);
		assert.deepEqual(sql.prepare("SELECT * FROM mail_inbox_heads ORDER BY mailbox_id,thread_key").all(),
			sql.prepare("SELECT * FROM mail_inbox_initial ORDER BY mailbox_id,thread_key").all());
		assert.deepEqual(sql.prepare("SELECT * FROM mail_inbox_sizes ORDER BY mailbox_id").all(),
			sql.prepare("SELECT mailbox_id,count(*) total FROM mail_inbox_initial GROUP BY mailbox_id ORDER BY mailbox_id").all());
		await compareWithReference(f, "owner", "box");
	};
	await check();
	assert.deepEqual(await page(), { ids: ["b", "c"], total: 2 });
	assert.deepEqual(await page({ createdAt: 9, id: "b" }), { ids: ["c"], total: 2 });
	assert.deepEqual(await page(undefined, 1), { ids: ["c"], total: 2 });
	for (const filter of ["q=x","category=orders","inboxPolicy=primary_only","starred=true","read=read","folderId=work"]) {
		const query = new URLSearchParams(params);
		for (const [key, value] of new URLSearchParams(filter)) query.set(key, value);
		assert.equal(await app.inboxPage(f.db, query, 25, 0), null);
	}
	for (const change of [
		"UPDATE messages SET read=1,starred=1 WHERE id='b'",
		"UPDATE message_labels SET folder_id='home' WHERE message_id='b'",
		"DELETE FROM folders WHERE id='home'",
		"UPDATE messages SET mailbox_id='other' WHERE id='b'",
		"UPDATE messages SET status='archived' WHERE id='a'",
		"UPDATE messages SET category='invoices',thread_id='t' WHERE id='d'",
		"UPDATE messages SET status='received',created_at=20 WHERE id='a'",
		"DELETE FROM messages WHERE id='a'",
		"UPDATE messages SET snoozed_until=1 WHERE id='d'",
	]) {
		sql.exec(change);
		await check();
	}
	assert.deepEqual(await page(), { ids: ["d","c"], total: 2 });
	sql.exec("UPDATE messages SET thread_id='t' WHERE id='c'");
	assert.deepEqual(await page(), { ids: ["d"], total: 1 });
	sql.exec("UPDATE messages SET created_at=100 WHERE id='c'");
	assert.deepEqual(await page(), { ids: ["c"], total: 1 });
	sql.exec("UPDATE messages SET snoozed_until=unixepoch()+3600 WHERE id='c'");
	assert.deepEqual(await page(), { ids: ["d"], total: 1 });
	await app.restoreDatabaseRecords(f.DB, before.buffer);
	await check();
	assert.deepEqual(await page(), { ids: ["b", "c"], total: 2 });
	const backup = await app.exportDatabaseRecords(f.DB);
	assert.ok(!Object.keys(JSON.parse(new TextDecoder().decode(backup)).tables).some(key => /^mail_(count|inbox)_/.test(key)));
	await app.restoreDatabaseRecords(f.DB, backup.buffer);
	await check();
});

test("mail snoozed long ago that has since left the inbox adds no rows to an inbox page", async t => {
	const f = await database(t);
	const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
	const options = { name: "expired-snoozes", modules: true, script: "export default { fetch() { return new Response('ok'); } };", d1Databases: ["DB"], compatibilityDate: "2026-05-20" };
	const mf = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(options) : options);
	t.after(() => mf.dispose());
	const d1 = await mf.getD1Database("DB");
	for (const migration of JSON.parse(readFileSync(join(root, "src/lib/migrations/bundle.json"), "utf8")).migrations) {
		await d1.batch(migration.statements.map(statement => d1.prepare(statement)));
	}
	const exec = async sql => { f.DB.db.exec(sql); await d1.prepare(sql).run(); };
	for (const sql of [
		"INSERT INTO users (id,email,password_hash,name,role,created_at) VALUES ('owner','owner@example.test','hash','Owner','admin',1)",
		"INSERT INTO domains (id,user_id,hostname,zone_id,status,created_at) VALUES ('dom','owner','example.test','manual','active',1)",
		"INSERT INTO mailboxes (id,user_id,domain_id,local_part,type,created_at) VALUES ('box','owner','dom','owner','personal',1)",
		"INSERT INTO folders (id,user_id,mailbox_id,name,created_at) VALUES ('kept','owner','box','Kept',1)",
		`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
		INSERT INTO messages (id,user_id,mailbox_id,direction,from_addr,to_addr,status,category,thread_id,created_at,read)
		SELECT printf('inbox-%04d', i),'owner','box','inbound','a@x.test','b@x.test','received','primary',printf('thread-%03d', i % 150),1700000000 + i,1 FROM n`,
	]) await exec(sql);
	const params = new URLSearchParams("mailboxId=box&direction=inbound&status=received&category=primary&group=thread");
	const measure = async () => {
		f.statements.length = 0;
		const page = await app.inboxPage(f.db, params, 25, 0);
		let rows = 0;
		for (const { sql, values } of f.statements) rows += (await d1.prepare(sql).bind(...values).all()).meta.rows_read;
		return { page, rows };
	};
	const fresh = await measure();
	assert.equal(fresh.page.total, 150);

	// Snoozes that ran out long ago keep their time. Since then the mail was archived, deleted,
	// marked as spam, filed in a folder or sorted out of the inbox; none of it can return without a write.
	await exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
		INSERT INTO messages (id,user_id,mailbox_id,direction,from_addr,to_addr,status,category,folder_id,thread_id,created_at,read,snoozed_until)
		SELECT printf('old-%04d', i),'owner','box','inbound','a@x.test','b@x.test',
			CASE i % 4 WHEN 0 THEN 'archived' WHEN 1 THEN 'trash' WHEN 2 THEN 'spam' ELSE 'received' END,
			CASE WHEN i % 8 = 3 THEN 'promotions' ELSE 'primary' END, CASE WHEN i % 8 = 7 THEN 'kept' END,
			printf('old-%04d', i),1600000000 + i,1,1650000000 + i FROM n`);
	const aged = await measure();
	t.diagnostic(`D1 rows read for the first inbox page: ${fresh.rows} without old snoozes, ${aged.rows} with 1,000 that left the inbox`);
	assert.deepEqual(aged.page, fresh.page);
	assert.equal(aged.rows, fresh.rows);

	// A snooze that ran out on mail still in the inbox brings it back.
	await exec(`INSERT INTO messages (id,user_id,mailbox_id,direction,from_addr,to_addr,status,category,thread_id,created_at,read,snoozed_until)
		VALUES ('returned','owner','box','inbound','a@x.test','b@x.test','received','primary','returned',1700000601,0,1650000000)`);
	const returned = await measure();
	assert.equal(returned.page.total, 151);
	assert.equal(returned.page.ids[0], "returned");
});
