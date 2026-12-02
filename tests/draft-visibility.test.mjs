// Drafts and templates belong to the user who wrote them, even in a shared mailbox others can read
// (GHSA-j9c2 §4.1, adapted from upstream f6594ca4, 3b2cdbde, 803b9ff3, 7b476814 without its
// `private_draft` column). Every check runs the real routes against the real migrations.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { build } from "esbuild";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-draft-visibility-"));
after(() => rmSync(directory, { recursive: true, force: true }));
writeFileSync(join(directory, "headers.mjs"), "export async function cookies() { return { get: () => undefined }; }");
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { getDb } from "./src/db/index.ts";
			export { users } from "./src/db/schema/index.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { GET as listMessages } from "./src/app/api/messages/route.ts";
			export { GET as counts } from "./src/app/api/messages/counts/route.ts";
			export { GET as navigation } from "./src/app/api/messages/navigation/route.ts";
			export { GET as message } from "./src/app/api/messages/[messageId]/route.ts";
			export { GET as thread } from "./src/app/api/messages/[messageId]/thread/route.ts";
			export { GET as original } from "./src/app/api/messages/[messageId]/original/route.ts";
			export { GET as attachment } from "./src/app/api/messages/[messageId]/attachments/[attachmentId]/route.ts";
			export { POST as star } from "./src/app/api/messages/[messageId]/star/route.ts";
			export { POST as setStatus } from "./src/app/api/messages/[messageId]/status/route.ts";
			export { POST as createDraft } from "./src/app/api/drafts/route.ts";
			export { POST as driveAttachments } from "./src/app/api/drive/attachments/route.ts";
			export { exportMailboxToMbox } from "./src/lib/export/mbox.ts";
			export { syncForDevice } from "./src/lib/app-sync/sync.ts";
			export { emailGet, emailQuery } from "./src/lib/jmap/emails.ts";
			export { mailboxGet } from "./src/lib/jmap/mailboxes.ts";
			export { readBlob } from "./src/lib/jmap/blobs.ts";
			export { runEmailTool } from "./src/lib/agent/tools.ts";
		`,
		resolveDir: root,
		sourcefile: "draft-visibility-entry.ts",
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

async function fixture(t) {
	const DB = new app.SqliteDatabase(":memory:");
	t.after(() => { DB.db.close(); delete globalThis.__mailflareNodeEnv; });
	await app.applyMigrations(DB, join(root, "drizzle/migrations"));
	DB.db.exec(`
		INSERT INTO users (id,email,password_hash,name,role,created_at) VALUES
			('owner','owner@example.test','hash','Owner','admin',1),
			('reader','reader@example.test','hash','Reader','user',1),
			('writer','writer@example.test','hash','Writer','user',1),
			('manager','manager@example.test','hash','Manager','user',1);
		INSERT INTO domains (id,user_id,hostname,zone_id,status,created_at) VALUES ('dom','owner','example.test','manual','active',1);
		INSERT INTO mailboxes (id,user_id,domain_id,local_part,type,created_at) VALUES ('team','owner','dom','team','shared',1);
		INSERT INTO mailbox_access (id,mailbox_id,user_id,permission,created_at) VALUES
			('a1','team','reader','read_only',1),('a2','team','writer','send_on_behalf',1),('a3','team','manager','full_access',1);
		INSERT INTO messages (id,user_id,mailbox_id,direction,from_addr,to_addr,subject,snippet,text_body,status,read,raw_r2_key,thread_id,created_at) VALUES
			('in1','owner','team','inbound','Sender <sender@outside.test>','team@example.test','Question','Hello','Hello','received',0,NULL,'thr1',${Math.floor(Date.now() / 1000) - 60}),
			('wdraft','writer','team','outbound','team@example.test','secret@partner.test','Writer draft','Secret plan','Secret plan','draft',1,'drafts/wdraft.eml','thr1',${Math.floor(Date.now() / 1000) - 30}),
			('otpl','owner','team','outbound','team@example.test','','Owner template','Template text','Template text','template',1,NULL,NULL,${Math.floor(Date.now() / 1000) - 20});
		INSERT INTO message_attachments (id,message_id,filename,content_type,size,r2_key,disposition,created_at) VALUES
			('watt','wdraft','plan.pdf','application/pdf',4,'attachments/watt','attachment',1),
			('inatt','in1','invoice.pdf','application/pdf',4,'attachments/inatt','attachment',1);
	`);
	const reads = [];
	const object = () => ({ body: new Blob(["data"]).stream(), size: 4, arrayBuffer: async () => new TextEncoder().encode("data").buffer, writeHttpMetadata: () => {} });
	const env = { DB, MAILFLARE_RUNTIME: "node", BUCKET: { get: async (key) => { reads.push(key); return object(); }, head: async () => object(), put: async () => {}, delete: async () => {} } };
	globalThis.__mailflareNodeEnv = env;
	const db = app.getDb(env);
	const tokens = {};
	for (const id of ["owner", "reader", "writer", "manager"]) tokens[id] = await app.createSession(env, id);
	const request = (who, path, init = {}) => new Request(`https://mailflare.test${path}`, { ...init, headers: { Authorization: `Bearer ${tokens[who]}`, "Content-Type": "application/json", ...(init.headers ?? {}) } });
	const user = async (id) => (await db.select().from(app.users)).find((row) => row.id === id);
	const jmap = async (id) => ({ env, db, auth: { userId: id, email: `${id}@example.test`, scopes: ["jmap"], mailboxIds: null, user: await user(id) }, accountId: id, origin: "http://test", createdIds: {} });
	return { DB, env, db, reads, request, user, jmap };
}

const params = (messageId, extra = {}) => ({ params: Promise.resolve({ messageId, ...extra }) });

test("lists, searches, counts and navigation leave out another user's draft", async (t) => {
	const f = await fixture(t);
	const ids = async (who, query) => (await (await app.listMessages(f.request(who, `/api/messages?${query}`))).json()).messages.map((row) => row.id);
	for (const who of ["reader", "manager", "owner"]) {
		assert.deepEqual(await ids(who, "mailboxId=team&status=draft"), [], who);
		assert.deepEqual(await ids(who, "mailboxId=team&q=Secret"), [], who);
		const counts = (await (await app.counts(f.request(who, "/api/messages/counts?mailboxId=team"))).json()).counts;
		assert.equal(counts.folders.drafts.total, 0, who);
	}
	assert.deepEqual(await ids("writer", "mailboxId=team&status=draft"), ["wdraft"]);
	assert.deepEqual(await ids("writer", "mailboxId=team&q=Secret"), ["wdraft"]);
	assert.equal((await (await app.counts(f.request("writer", "/api/messages/counts?mailboxId=team"))).json()).counts.folders.drafts.total, 1);
	// Templates are listed only to their author.
	assert.deepEqual(await ids("manager", "mailboxId=team&status=template"), []);
	assert.deepEqual(await ids("owner", "mailboxId=team&status=template"), ["otpl"]);
	const nav = await (await app.navigation(f.request("reader", "/api/messages/navigation?folder=all&mailboxId=team&q=Secret&messageId=in1"))).json();
	assert.ok(!JSON.stringify(nav).includes("wdraft"));
});

test("the draft, its thread, original and attachments are missing for everyone but its author", async (t) => {
	const f = await fixture(t);
	for (const who of ["reader", "manager", "owner"]) {
		assert.equal((await app.message(f.request(who, "/api/messages/wdraft"), params("wdraft"))).status, 404, who);
		assert.equal((await app.thread(f.request(who, "/api/messages/wdraft/thread"), params("wdraft"))).status, 404, who);
		assert.equal((await app.original(f.request(who, "/api/messages/wdraft/original"), params("wdraft"))).status, 404, who);
		assert.equal((await app.attachment(f.request(who, "/api/messages/wdraft/attachments/watt"), params("wdraft", { attachmentId: "watt" }))).status, 404, who);
	}
	assert.deepEqual(f.reads, []);
	assert.equal((await app.message(f.request("writer", "/api/messages/wdraft"), params("wdraft"))).status, 200);
	assert.equal((await app.original(f.request("writer", "/api/messages/wdraft/original"), params("wdraft"))).status, 200);
	assert.equal((await app.attachment(f.request("writer", "/api/messages/wdraft/attachments/watt"), params("wdraft", { attachmentId: "watt" }))).status, 200);
	assert.equal((await app.message(f.request("manager", "/api/messages/otpl"), params("otpl"))).status, 404);
	assert.equal((await app.message(f.request("owner", "/api/messages/otpl"), params("otpl"))).status, 200);
	// The conversation of the inbound message does not carry the draft either.
	const thread = await (await app.thread(f.request("reader", "/api/messages/in1/thread"), params("in1"))).json();
	assert.ok(!JSON.stringify(thread).includes("Secret plan"));
});

test("writes, forwards and Drive treat another user's draft as missing", async (t) => {
	const f = await fixture(t);
	const post = (who, path, body) => f.request(who, path, { method: "POST", body: JSON.stringify(body) });
	assert.equal((await app.star(post("manager", "/api/messages/wdraft/star", { starred: true }), params("wdraft"))).status, 404);
	assert.equal((await app.setStatus(post("manager", "/api/messages/wdraft/status", { status: "trash" }), params("wdraft"))).status, 404);
	assert.equal(f.DB.db.prepare("SELECT status, starred FROM messages WHERE id='wdraft'").get().status, "draft");
	assert.equal((await app.driveAttachments(post("manager", "/api/drive/attachments", { action: "trash", ids: ["watt"] }))).status, 403);
	assert.equal(f.DB.db.prepare("SELECT trashed_at FROM message_attachments WHERE id='watt'").get().trashed_at, null);
	// The same manager may still star and trash the mailbox's own mail.
	assert.equal((await app.star(post("manager", "/api/messages/in1/star", { starred: true }), params("in1"))).status, 200);
	assert.equal((await (await app.driveAttachments(post("manager", "/api/drive/attachments", { action: "trash", ids: ["inatt"] }))).json()).count, 1);
	const forward = await app.createDraft(post("writer", "/api/drafts", { mailboxId: "team", from: "team@example.test", to: "x@outside.test", subject: "Fwd", forwardOfMessageId: "otpl" }));
	assert.equal(forward.status, 404);
});

test("exports, the device sync and the assistant leave out another user's draft", async (t) => {
	const f = await fixture(t);
	assert.ok(!(await app.exportMailboxToMbox(f.env, "team", "reader")).includes("Secret plan"));
	assert.ok((await app.exportMailboxToMbox(f.env, "team", "writer")).includes("Secret plan"));
	const synced = async (who) => (await app.syncForDevice(f.env, await f.user(who), { cursor: null, days: 30, limit: 50 })).messages.map((row) => row.id).sort();
	assert.deepEqual(await synced("reader"), ["in1"]);
	assert.deepEqual(await synced("writer"), ["in1", "wdraft"]);
	const context = async (who) => ({ env: f.env, user: await f.user(who), mailboxId: "team", origin: "mcp", timeZone: "UTC" });
	await assert.rejects(app.runEmailTool(await context("manager"), "get_email", { emailId: "otpl" }), /not found/i);
	const thread = await app.runEmailTool(await context("reader"), "get_thread", { emailId: "in1" });
	assert.deepEqual(thread.emails.map((row) => row.id), ["in1"]);
});

test("JMAP reads, counts and blobs hide another user's draft", async (t) => {
	const f = await fixture(t);
	const reader = await f.jmap("reader");
	const got = await app.emailGet(reader, { ids: ["wdraft", "in1", "otpl"] });
	assert.deepEqual(got.list.map((row) => row.id), ["in1"]);
	assert.deepEqual(got.notFound.sort(), ["otpl", "wdraft"]);
	assert.deepEqual((await app.emailQuery(reader, {})).ids, ["in1"]);
	assert.equal(await app.readBlob(reader, "msg~wdraft"), null);
	assert.equal(await app.readBlob(reader, "att~watt"), null);
	const boxes = (await app.mailboxGet(reader, { ids: null })).list;
	assert.equal(boxes.find((box) => box.id === "team~drafts")?.totalEmails ?? 0, 0);
	const writer = await f.jmap("writer");
	assert.deepEqual((await app.emailGet(writer, { ids: ["wdraft"] })).list.map((row) => row.id), ["wdraft"]);
	assert.ok(await app.readBlob(writer, "att~watt"));
	assert.equal((await app.mailboxGet(writer, { ids: null })).list.find((box) => box.id === "team~drafts").totalEmails, 1);
});
