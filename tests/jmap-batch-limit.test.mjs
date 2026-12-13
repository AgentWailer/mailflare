import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * D1 caps bound parameters per query at 100, but `Email/get` legally serves
 * up to 200 ids (LIMITS.maxObjectsInGet), so `loadMessages`,
 * `threadGet`, and `loadAttachmentsByMessage` fetch in batches. These tests
 * pin the observable contract across batch boundaries — every id answered
 * once, no duplicated rows or attachments — plus the rule that a serverFail
 * description never echoes SQL internals to the client. Everything runs
 * against an in-memory SQLite database; no Workers binding is touched.
 */
const outDir = mkdtempSync(join(root, "node_modules", "mailflare-jmap-batch-test-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { getDb } from "./src/db/index.ts";
			export { mailboxQuery } from "./src/lib/jmap/mailboxes.ts";
			export { emailQuery, emailGet, loadMessages, threadGet } from "./src/lib/jmap/emails.ts";
			export { loadAttachmentsByMessage } from "./src/lib/jmap/email-objects.ts";
			export { processRequest } from "./src/lib/jmap/processor.ts";
		`,
		resolveDir: root,
		sourcefile: "jmap-batch-test-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});

const { SqliteDatabase, applyMigrations, getDb, mailboxQuery, emailQuery, emailGet, loadMessages, threadGet, loadAttachmentsByMessage, processRequest } = await import(
	pathToFileURL(join(outDir, "entry.mjs")).href
);

const MAILBOX = "mbx_test";
async function fixture(t) {
	const database = new SqliteDatabase(":memory:");
	await applyMigrations(database, join(root, "drizzle/migrations"));
	t.after(() => database.db.close());
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
			('admin', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES
			('one', 'admin', 'one.test', 'zone-one', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, display_name, use_all_domains, type, disabled, created_at) VALUES
			('${MAILBOX}', 'admin', 'one', 'support', 'Support', 1, 'personal', 0, 1);
	`);
	// Enforce the actual D1 limit even though local SQLite allows more parameters.
 const prepare = database.prepare.bind(database);
 database.prepare = query => {
  const statement = prepare(query), bind = statement.bind.bind(statement);
  statement.bind = (...values) => { assert(values.length <= 100, `D1 parameter cap: ${values.length}`); return bind(...values); };
  return statement;
 };
 const env = { DB: database };
	const ctx = {
		env,
		db: getDb(env),
		auth: { userId: "admin", email: "owner@one.test", scopes: ["jmap"], mailboxIds: null, user: { id: "admin", email: "owner@one.test", role: "admin" } },
		accountId: "admin",
		origin: "http://test",
		createdIds: {},
	};
	return { database, ctx };
}

const ids = (count) => Array.from({ length: count }, (_, i) => `msg_${String(i).padStart(4, "0")}`);

function seedMessages(database, idList) {
	database.db.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, read, starred, created_at)
		VALUES ${idList.map((id) => `('${id}', 'admin', '${MAILBOX}', 'inbound', 'a@one.test', 'support@one.test', 'received', 0, 0, 2)`).join(", ")};
	`);
}

test("Email/get returns every row across batch boundaries without duplicates", async (t) => {
	const { database, ctx } = await fixture(t);
	seedMessages(database, ids(160));
	const requested = [...ids(160), "msg_0000", "msg_0001"];

	const result = await emailGet(ctx, { ids: requested, properties: ["keywords"] });
	assert.equal(result.list.length, 160, "each requested id appears exactly once");
	assert.deepEqual(result.notFound, []);
});

test("loadMessages preserves the unique-result contract for repeated ids", async (t) => {
	const { database, ctx } = await fixture(t);
	seedMessages(database, ids(120));
	const rows = await loadMessages(ctx, [...ids(120), "msg_0000"]);
	assert.equal(rows.length, 120, "duplicate ids do not duplicate rows");
});

test("Thread/get groups every thread across batches", async (t) => {
	const { database, ctx } = await fixture(t);
	seedMessages(database, ids(150));
	const requested = [...ids(150), "msg_0000"];

	const result = await threadGet(ctx, { ids: requested });
	assert.equal(result.list.length, 150, "one group per unique thread id");
	assert.deepEqual(result.notFound, []);
	assert.ok(result.list.every((group) => group.emailIds.length === 1));
});

test("attachment loading survives more than 100 message ids", async (t) => {
	const { database, ctx } = await fixture(t);
	database.db.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, read, starred, created_at)
		VALUES ('msg_a', 'admin', '${MAILBOX}', 'inbound', 'a@one.test', 'support@one.test', 'received', 0, 0, 2),
		       ('msg_b', 'admin', '${MAILBOX}', 'inbound', 'a@one.test', 'support@one.test', 'received', 0, 0, 2);
		INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at)
		VALUES ('att_1', 'msg_a', 'a.txt', 'text/plain', 3, 'attachment', 'r2_1', 2),
		       ('att_2', 'msg_b', 'b.txt', 'text/plain', 3, 'attachment', 'r2_2', 2);
	`);
	const map = await loadAttachmentsByMessage(ctx, ["msg_a", "msg_b", ...ids(150), "msg_a"]);
	assert.equal(map.size, 2);
	assert.equal(map.get("msg_a").length, 1, "repeated id does not append its attachments twice");
	assert.equal(map.get("msg_b").length, 1);
});

test("serverFail descriptions never echo error internals", async (t) => {
 const {ctx} = await fixture(t);
 const originalSelect = ctx.db.select.bind(ctx.db);
 let thrown = false;
 ctx.db.select = (...args) => {
  if (!thrown) { thrown = true; throw new Error('Failed query: select secret from messages params: private@example.test'); }
  return originalSelect(...args);
 };
 const response = await processRequest(ctx, { methodCalls: [["Email/get", { ids: ["msg_x"] }, "c0"]] });
 const [name, error] = response.methodResponses[0];
 assert.equal(name, "error"); assert.equal(error.type, "serverFail");
 assert.ok(!/select|params|private@example/i.test(error.description));
});

test("many mailbox grants do not exhaust D1 parameters or expose other owners", async t => {
 const {database,ctx}=await fixture(t);
 const add=database.db.prepare("INSERT INTO mailboxes(id,user_id,domain_id,local_part,display_name,type,disabled,created_at) VALUES(?,'admin','one',?,?,'personal',0,1)");
 for(let i=0;i<105;i++)add.run('box'+i,'box'+i,'Box '+i);
 seedMessages(database,ids(120));
 database.db.exec("INSERT INTO users(id,email,password_hash,name,created_at) VALUES('other','other@example.test','x','Other',1); INSERT INTO domains(id,user_id,hostname,zone_id,created_at) VALUES('other-domain','other','other.test','z',1); INSERT INTO mailboxes(id,user_id,domain_id,local_part,created_at) VALUES('other-box','other','other-domain','other',1); INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,status,created_at) VALUES('secret','other','other-box','inbound','private@example.test','other@example.test','received',1)");
 const result=await emailGet(ctx,{ids:[...ids(120),'secret'],properties:['subject']});
 assert.equal(result.list.length,120);assert.deepEqual(result.notFound,['secret']);
 const page = await emailQuery(ctx, { calculateTotal: true, limit: 100 });
 assert.equal(page.total, 120);
 assert.equal(page.ids.length, 100);
 assert.ok(!page.ids.includes('secret'));
});

test("Email/query pages the complete result and resolves deep anchors before and after collapsing", async t => {
	const { database, ctx } = await fixture(t);
	const all = Array.from({ length: 10_005 }, (_, i) => `m${String(i).padStart(5, "0")}`);
	seedMessages(database, all);
	database.db.exec("UPDATE messages SET thread_id = 'pair' WHERE id IN ('m00002', 'm00003')");
	const deep = await emailQuery(ctx, { calculateTotal: true, position: 10001, limit: 2 });
	assert.equal(deep.total, all.length);
	assert.deepEqual(deep.ids, ["m00003", "m00002"]);
	const tail = await emailQuery(ctx, { position: -2 });
	assert.equal(tail.position, 10003);
	assert.deepEqual(tail.ids, ["m00001", "m00000"]);
	assert.equal("total" in tail, false);
	const anchor = await emailQuery(ctx, { anchor: "m00002", anchorOffset: -1, limit: 2 });
	assert.equal(anchor.position, 10001);
	assert.deepEqual(anchor.ids, deep.ids);
	const collapsed = await emailQuery(ctx, { collapseThreads: true, calculateTotal: true, anchor: "m00003", anchorOffset: 1 });
	assert.equal(collapsed.total, all.length - 1);
	assert.equal(collapsed.position, 10002);
	assert.deepEqual(collapsed.ids, tail.ids);
	assert.deepEqual(await emailQuery(ctx, { anchor: "m00002", collapseThreads: true }), { type: "anchorNotFound" });
});

test("Email/query orders thread heads by the requested sort and bounds numeric arguments", async t => {
	const { database, ctx } = await fixture(t);
	seedMessages(database, ["a", "b", "c"]);
	database.db.exec("UPDATE messages SET thread_id = 'pair' WHERE id IN ('a', 'b'); UPDATE messages SET subject = id");
	const sorted = await emailQuery(ctx, { sort: [{ property: "subject" }], collapseThreads: true, anchor: "a", anchorOffset: -1 });
	assert.equal(sorted.position, 0);
	assert.deepEqual(sorted.ids, ["a", "c"]);
	const collapsed = await emailQuery(ctx, { collapseThreads: true, calculateTotal: true, limit: 1 });
	assert.equal(collapsed.total, 2);
	assert.deepEqual(collapsed.ids, ["c"]);
	assert.deepEqual((await emailQuery(ctx, { limit: 0 })).ids, []);
	for (const args of [{ limit: -1 }, { limit: "25" }, { position: 2.5 }, { anchor: "a", anchorOffset: Infinity }])
		await assert.rejects(emailQuery(ctx, args), { type: "invalidArguments" });
});

test("query arguments follow anchor precedence and report only requested totals and enforced limits", async t => {
	const { database, ctx } = await fixture(t);
	seedMessages(database, ["a", "b", "c"]);
	for (const limit of [undefined, null, 300]) {
		const result = await emailQuery(ctx, { limit, anchor: "b", position: 99 });
		assert.equal(result.limit, 250);
		assert.deepEqual(result.ids, ["b", "a"]);
		assert.equal("total" in result, false);
	}
	const page = await emailQuery(ctx, { limit: 1, position: 1, anchorOffset: "ignored" });
	assert.deepEqual(page.ids, ["b"]);
	assert.equal("limit" in page, false);
	for (const args of [{anchor: "b", anchorOffset: 5}, {position: -1, limit: 0}]) {
		const result = await emailQuery(ctx, {...args, calculateTotal: true});
		assert.deepEqual(result.ids, []);
		assert.equal(result.total, 3);
	}
	const boxes = await mailboxQuery(ctx, {});
	assert.equal("total" in boxes, false);
	const last = await mailboxQuery(ctx, {position: -1, calculateTotal: true});
	assert.deepEqual(last.ids, boxes.ids.slice(-1));
	assert.equal(last.total, boxes.ids.length);
});

test("relative position, total and IDs are selected from one message snapshot", async t => {
	const { database, ctx } = await fixture(t);
	seedMessages(database, ["a", "b", "c"]);
	const prepare = database.prepare.bind(database);
	let reads = 0;
	database.prepare = query => {
		if (/from "messages"/i.test(query)) reads++;
		return prepare(query);
	};
	for (const args of [{anchor: "b"}, {position: -2}, {anchor: "b", collapseThreads: true}]) {
		reads = 0;
		const page = await emailQuery(ctx, {...args, calculateTotal: true});
		assert.deepEqual(page.ids, ["b", "a"]);
		assert.equal(page.total, 3);
		assert.equal(reads, 1);
	}
});
