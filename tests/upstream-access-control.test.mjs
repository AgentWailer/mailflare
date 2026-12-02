// Access-control fixes adopted from upstream (GHSA-8q9w, -5whm, -2pwc, -p29w, -j9c2 §4, -5xx6), checked
// against the real migrations: each case shows the refusal for the wrong account and success for the right one.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { build } from "esbuild";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-access-control-"));
after(() => rmSync(directory, { recursive: true, force: true }));
writeFileSync(join(directory, "headers.mjs"), "export async function cookies() { return { get: () => undefined }; }");
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { FileBucket } from "./server/runtime/file-bucket.ts";
			export { B2Bucket } from "./src/lib/storage/b2-bucket.ts";
			export { getDb } from "./src/db/index.ts";
			export { users } from "./src/db/schema/index.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { POST as addAlias } from "./src/app/api/mailboxes/[id]/aliases/route.ts";
			export { resolveInboundAddress } from "./src/lib/email/routing.ts";
			export { emailSet } from "./src/lib/jmap/emails.ts";
			export { mailboxSet } from "./src/lib/jmap/mailboxes.ts";
			export { readBlob, storeUpload } from "./src/lib/jmap/blobs.ts";
			export { runEmailTool } from "./src/lib/agent/tools.ts";
			export { GET as getContact, PATCH as renameContact } from "./src/app/api/contacts/route.ts";
			export { GET as contactAvatar, DELETE as deleteContactAvatar } from "./src/app/api/contacts/avatar/route.ts";
			export { POST as blockContact } from "./src/app/api/contacts/block/route.ts";
			export { processMboxJob } from "./src/lib/import/mbox-jobs.ts";
			export { getPublicDriveItem } from "./src/lib/drive/access.ts";
			export { GET as driveItems } from "./src/app/api/drive/items/route.ts";
		`,
		resolveDir: root,
		sourcefile: "access-control-entry.ts",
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

async function fixture(t, bucket = {}) {
	const DB = new app.SqliteDatabase(":memory:");
	t.after(() => { DB.db.close(); delete globalThis.__mailflareNodeEnv; });
	await app.applyMigrations(DB, join(root, "drizzle/migrations"));
	DB.db.exec(`
		INSERT INTO users (id,email,password_hash,name,role,created_by_user_id,can_manage_mailboxes,created_at) VALUES
			('owner','owner@example.test','hash','Owner','admin',NULL,0,1),
			('reader','reader@example.test','hash','Reader','user','owner',0,1),
			('writer','writer@example.test','hash','Writer','user','owner',0,1),
			('manager','manager@example.test','hash','Manager','admin','owner',1,1),
			('colleague','info@example.test','hash','Colleague','user','owner',0,1);
		INSERT INTO domains (id,user_id,hostname,zone_id,status,created_at) VALUES
			('one','owner','example.test','manual','active',1),('two','owner','second.test','manual','active',1);
		INSERT INTO mailboxes (id,user_id,domain_id,local_part,type,use_all_domains,created_at) VALUES
			('team','owner','one','team','shared',0,1),
			('readerbox','reader','one','reader','personal',0,1),
			('info','colleague','one','info','personal',1,1),
			('ownerbox','owner','one','owner','personal',0,1);
		INSERT INTO mailbox_access (id,mailbox_id,user_id,permission,created_at) VALUES
			('a1','team','reader','read_only',1),('a2','team','writer','send_on_behalf',1),('a3','team','manager','full_access',1);
		INSERT INTO folders (id,user_id,mailbox_id,name,created_at) VALUES ('fteam','owner','team','Projects',1),('fread','reader','readerbox','Mine',1);
		INSERT INTO messages (id,user_id,mailbox_id,direction,from_addr,to_addr,subject,status,read,folder_id,created_at) VALUES
			('in1','owner','team','inbound','Sender <sender@outside.test>','team@example.test','Question','received',0,NULL,1),
			('foldered','owner','team','inbound','sender@outside.test','team@example.test','Filed','received',1,'fteam',1),
			('rin','reader','readerbox','inbound','friend@outside.test','reader@example.test','Hi','received',0,NULL,1),
			('wdraft','writer','team','outbound','team@example.test','x@partner.test','Mine','draft',1,NULL,1),
			('private','owner','ownerbox','inbound','Private Person <private@elsewhere.test>','owner@example.test','Personal','received',1,NULL,1);
		INSERT INTO contacts (id,user_id,email,display_name,source,avatar_key,created_at) VALUES
			('c1','owner','sender@outside.test','Known Sender','inbound',NULL,1),
			('c2','owner','private@elsewhere.test','Private Person','inbound','avatars/private',1);
	`);
	const env = { DB, MAILFLARE_RUNTIME: "node", BUCKET: { get: async () => null, head: async () => null, put: async () => {}, delete: async () => {}, ...bucket } };
	globalThis.__mailflareNodeEnv = env;
	const db = app.getDb(env);
	const tokens = {};
	for (const id of ["owner", "reader", "writer", "manager", "colleague"]) tokens[id] = await app.createSession(env, id);
	const request = (who, path, init = {}) => new Request(`https://mailflare.test${path}`, { ...init, headers: { Authorization: `Bearer ${tokens[who]}`, "Content-Type": "application/json" } });
	const user = async (id) => (await db.select().from(app.users)).find((row) => row.id === id);
	const jmap = async (id) => ({ env, db, auth: { userId: id, email: `${id}@example.test`, scopes: ["jmap"], mailboxIds: null, user: await user(id) }, accountId: id, origin: "http://test", createdIds: {} });
	const row = (sql) => DB.db.prepare(sql).get();
	return { DB, env, db, request, user, jmap, row };
}

test("aliases: only accounts that may create addresses on the domain, and never over an all-domains address", async (t) => {
	const f = await fixture(t);
	const add = (who, mailboxId, body) => app.addAlias(f.request(who, `/api/mailboxes/${mailboxId}/aliases`, { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id: mailboxId }) });
	// The reader manages their own mailbox but may not create addresses on the owner's domains.
	assert.equal((await add("reader", "readerbox", { domainId: "two", localPart: "boss" })).status, 404);
	// info@second.test reaches the colleague through "Use all domains"; an alias must not take it over.
	assert.equal((await add("owner", "team", { domainId: "two", localPart: "info" })).status, 409);
	assert.equal((await add("owner", "team", { domainId: "two", localPart: "i.n.f.o+x" })).status, 409);
	assert.equal(f.row("SELECT count(*) n FROM mailbox_aliases").n, 0);
	assert.equal((await app.resolveInboundAddress(f.db, "info@second.test")).mailbox.mailboxId, "info");
	// The domain owner and an account they created with mailbox management may add a free address.
	assert.equal((await add("owner", "team", { domainId: "two", localPart: "sales" })).status, 200);
	assert.equal((await add("manager", "team", { domainId: "two", localPart: "billing" })).status, 200);
	assert.equal((await app.resolveInboundAddress(f.db, "sales@second.test")).mailbox.mailboxId, "team");
});

test("JMAP Mailbox/set only touches folders of the mailbox whose permission was checked", async (t) => {
	const f = await fixture(t);
	const reader = await f.jmap("reader");
	// The reader has full access to their own mailbox and read-only access to the team's.
	const destroyed = await app.mailboxSet(reader, { destroy: ["readerbox~f~fteam"], onDestroyRemoveEmails: true });
	assert.deepEqual(destroyed.notDestroyed, { "readerbox~f~fteam": { type: "notFound" } });
	assert.equal(f.row("SELECT status FROM messages WHERE id='foldered'").status, "received");
	assert.ok(f.row("SELECT id FROM folders WHERE id='fteam'"));
	const renamed = await app.mailboxSet(reader, { update: { "team~f~fteam": { name: "Mine now" } } });
	assert.equal(renamed.notUpdated["team~f~fteam"].type, "forbidden");
	assert.equal(f.row("SELECT name FROM folders WHERE id='fteam'").name, "Projects");
	assert.equal((await app.mailboxSet(reader, { update: { "readerbox~f~fteam": { name: "x" } } })).notUpdated["readerbox~f~fteam"].type, "notFound");
	// Their own folder, and the team's folder for its owner, work.
	assert.deepEqual((await app.mailboxSet(reader, { update: { "readerbox~f~fread": { name: "Renamed" } } })).updated, { "readerbox~f~fread": null });
	const owner = await f.jmap("owner");
	assert.deepEqual((await app.mailboxSet(owner, { destroy: ["team~f~fteam"], onDestroyRemoveEmails: true })).destroyed, ["team~f~fteam"]);
	assert.equal(f.row("SELECT status FROM messages WHERE id='foldered'").status, "trash");
});

test("JMAP Email/set refuses a folder of another mailbox and needs full access to move or delete", async (t) => {
	const f = await fixture(t);
	const reader = await f.jmap("reader");
	for (const folder of ["readerbox~f~fteam", "readerbox~f~missing"]) {
		const result = await app.emailSet(reader, { update: { rin: { mailboxIds: { "readerbox~inbox": true, [folder]: true } } } });
		assert.equal(result.notUpdated.rin.type, "invalidProperties", folder);
	}
	assert.equal(f.row("SELECT count(*) n FROM message_labels WHERE message_id='rin'").n, 0);
	assert.deepEqual((await app.emailSet(reader, { update: { rin: { mailboxIds: { "readerbox~inbox": true, "readerbox~f~fread": true } } } })).updated, { rin: null });

	const writer = await f.jmap("writer");
	const moved = await app.emailSet(writer, { update: { in1: { mailboxIds: { "team~trash": true } } }, destroy: ["in1"] });
	assert.equal(moved.notUpdated.in1.type, "forbidden");
	assert.equal(moved.notDestroyed.in1.type, "forbidden");
	assert.equal(f.row("SELECT status FROM messages WHERE id='in1'").status, "received");
	// Flags and the delegate's own draft stay theirs.
	assert.deepEqual((await app.emailSet(writer, { update: { in1: { "keywords/$seen": true } }, destroy: ["wdraft"] })).destroyed, ["wdraft"]);
	assert.equal(f.row("SELECT read FROM messages WHERE id='in1'").read, 1);
	const manager = await f.jmap("manager");
	assert.deepEqual((await app.emailSet(manager, { destroy: ["in1"] })).destroyed, ["in1"]);
	assert.equal(f.row("SELECT status FROM messages WHERE id='in1'").status, "trash");
});

test("JMAP upload ids and storage keys cannot walk out of their prefix", async (t) => {
	const reads = [];
	const stored = new Map();
	const f = await fixture(t, {
		get: async (key) => { reads.push(key); const body = stored.get(key); return body ? { arrayBuffer: async () => body, httpMetadata: { contentType: "text/plain" }, customMetadata: {} } : null; },
		put: async (key, body) => { stored.set(key, body); },
	});
	const reader = await f.jmap("reader");
	for (const id of ["up~../../backups/full.json", "up~upl_x/../../other", "up~."]) assert.equal(await app.readBlob(reader, id), null, id);
	assert.deepEqual(reads, []);
	const upload = await app.storeUpload(reader, new TextEncoder().encode("hello").buffer, "text/plain", null);
	assert.equal(new TextDecoder().decode((await app.readBlob(reader, upload.blobId)).body), "hello");

	const folder = mkdtempSync(join(directory, "bucket-"));
	const files = new app.FileBucket(folder);
	await assert.rejects(files.put("jmap-uploads/u/../../escape", "x"), /segment/);
	await files.put("jmap-uploads/u/upl_1", "kept");
	assert.equal(await (await files.get("jmap-uploads/u/upl_1")).text(), "kept");
	// The same object reached through a dot segment from another user's prefix is not served.
	assert.equal(await files.get("jmap-uploads/other/../u/upl_1"), null);
	assert.equal(await files.head("jmap-uploads/other/./../u/upl_1"), null);
	assert.equal(existsSync(join(folder, "escape")), false);
	assert.equal(readFileSync(join(folder, "jmap-uploads/u/upl_1"), "utf8"), "kept");

	const fetched = [];
	const original = globalThis.fetch;
	t.after(() => { globalThis.fetch = original; });
	globalThis.fetch = async (input) => { fetched.push(String(input instanceof Request ? input.url : input)); return new Response(null, { status: 404 }); };
	const b2 = new app.B2Bucket({ keyId: "id", applicationKey: "secret", bucket: "box", endpoint: "s3.example.test", region: "us-west-004" });
	await assert.rejects(b2.get("jmap-uploads/u/../../backups/full.json"), /segment/);
	assert.deepEqual(fetched, []);
	assert.equal(await b2.get("jmap-uploads/u/upl_1"), null);
	assert.match(fetched[0], /\/jmap-uploads\/u\/upl_1$/);
});

test("assistant and MCP mail tools require the permission the matching REST route requires", async (t) => {
	const f = await fixture(t);
	const context = async (who) => ({ env: f.env, user: await f.user(who), mailboxId: "team", origin: "mcp", timeZone: "UTC" });
	for (const who of ["reader", "writer"]) {
		await assert.rejects(app.runEmailTool(await context(who), "move_email", { emailId: "in1", destination: "trash" }), /permission/i, who);
	}
	await assert.rejects(app.runEmailTool(await context("reader"), "draft_email", { to: "x@outside.test", subject: "Hi", body: "Hello" }), /permission/i);
	assert.equal(f.row("SELECT status FROM messages WHERE id='in1'").status, "received");
	assert.equal((await app.runEmailTool(await context("writer"), "draft_email", { to: "x@outside.test", subject: "Hi", body: "Hello" })).status, "draft_created");
	assert.equal((await app.runEmailTool(await context("manager"), "move_email", { emailId: "in1", destination: "trash" })).status, "approved");
	assert.equal(f.row("SELECT status FROM messages WHERE id='in1'").status, "trash");
});

test("a shared-mailbox delegate only sees and changes contacts seen on that mailbox", async (t) => {
	const f = await fixture(t);
	const contact = async (who, address) => (await (await app.getContact(f.request(who, `/api/contacts?mailboxId=team&address=${encodeURIComponent(address)}`))).json()).contact;
	assert.equal((await contact("reader", "private@elsewhere.test")).displayName, null);
	assert.equal((await contact("reader", "sender@outside.test")).displayName, "Known Sender");
	assert.equal((await contact("owner", "private@elsewhere.test")).displayName, "Private Person");
	assert.equal((await app.contactAvatar(f.request("reader", "/api/contacts/avatar?mailboxId=team&address=private@elsewhere.test"))).status, 404);

	const rename = (who, address) => app.renameContact(f.request(who, "/api/contacts", { method: "PATCH", body: JSON.stringify({ mailboxId: "team", address, displayName: "Renamed" }) }));
	assert.equal((await rename("manager", "private@elsewhere.test")).status, 403);
	assert.equal(f.row("SELECT display_name FROM contacts WHERE id='c2'").display_name, "Private Person");
	assert.equal((await app.deleteContactAvatar(f.request("manager", "/api/contacts/avatar?mailboxId=team&address=private@elsewhere.test", { method: "DELETE" }))).status, 403);
	assert.equal(f.row("SELECT avatar_key FROM contacts WHERE id='c2'").avatar_key, "avatars/private");
	const block = (who, address) => app.blockContact(f.request(who, "/api/contacts/block", { method: "POST", body: JSON.stringify({ mailboxId: "team", address }) }));
	assert.equal((await block("manager", "private@elsewhere.test")).status, 403);
	assert.equal(f.row("SELECT blocked FROM contacts WHERE id='c2'").blocked, 0);
	assert.equal((await rename("manager", "sender@outside.test")).status, 200);
	assert.equal(f.row("SELECT display_name FROM contacts WHERE id='c1'").display_name, "Renamed");
	assert.equal((await rename("owner", "private@elsewhere.test")).status, 200);

	// Wildcards in an address are matched literally, so such an address is still found on the mailbox's mail.
	f.DB.db.exec("INSERT INTO messages (id,user_id,mailbox_id,direction,from_addr,to_addr,status,created_at) VALUES ('pct','owner','team','inbound','odd%_name@outside.test','team@example.test','received',1)");
	assert.equal((await rename("manager", "odd%_name@outside.test")).status, 200);
	assert.equal((await rename("manager", "oddx_name@outside.test")).status, 403);
});

test("an MBOX import stops when its administrator loses access to the mailbox", async (t) => {
	const raw = new TextEncoder().encode("From sender@outside.test Wed Jan 01 12:00:00 2025\r\nFrom: sender@outside.test\r\nTo: team@example.test\r\nMessage-ID: <imported@outside.test>\r\nSubject: Imported\r\n\r\nBody\r\n");
	const objects = new Map([["mbox-imports/a.mbox", raw]]);
	const f = await fixture(t, {
		head: async (key) => objects.has(key) ? { key, size: objects.get(key).length, etag: "e" } : null,
		get: async (key, options) => { const bytes = objects.get(key); if (!bytes) return null; const data = options?.range ? bytes.slice(options.range.offset, options.range.offset + options.range.length) : bytes; return { etag: "e", size: bytes.length, body: new Blob([data]).stream(), arrayBuffer: async () => data.slice().buffer }; },
		put: async (key, value) => { objects.set(key, new Uint8Array(value)); },
	});
	f.env.AGENT_QUEUE = { send: async () => {} };
	f.DB.db.exec(`INSERT INTO mbox_import_jobs (id,user_id,mailbox_id,object_key,object_etag,object_size,status,created_at,updated_at) VALUES ('job','manager','team','mbox-imports/a.mbox','e',${raw.length},'pending',1,1)`);
	f.DB.db.exec("DELETE FROM mailbox_access WHERE id='a3'");
	await app.processMboxJob(f.env, "job");
	assert.equal(f.row("SELECT status FROM mbox_import_jobs WHERE id='job'").status, "failed");
	assert.equal(f.row("SELECT count(*) n FROM messages WHERE subject='Imported'").n, 0);
	f.DB.db.exec("INSERT INTO mailbox_access (id,mailbox_id,user_id,permission,created_at) VALUES ('a3','team','manager','full_access',1); UPDATE mbox_import_jobs SET status='pending',error=NULL");
	await app.processMboxJob(f.env, "job");
	assert.equal(f.row("SELECT status FROM mbox_import_jobs WHERE id='job'").status, "completed");
	assert.equal(f.row("SELECT count(*) n FROM messages WHERE subject='Imported'").n, 1);
});

test("Drive links and shares stop under a trashed folder and with a disabled owner", async (t) => {
	const f = await fixture(t);
	f.DB.db.exec(`
		INSERT INTO drive_items (id,owner_id,parent_id,kind,name,r2_key,link_token,trashed_at,created_at,updated_at) VALUES
			('folder','owner',NULL,'folder','Old',NULL,NULL,NULL,1,1),
			('file','owner','folder','file','plan.pdf','drive/file','tok',NULL,1,1);
		INSERT INTO drive_shares (id,item_id,user_id,role,created_at) VALUES ('s1','file','reader','view',1);
	`);
	const shared = async () => (await (await app.driveItems(f.request("reader", "/api/drive/items?view=shared"))).json()).items.map((item) => item.id);
	assert.equal((await app.getPublicDriveItem(f.db, "tok"))?.item.id, "file");
	assert.deepEqual(await shared(), ["file"]);
	f.DB.db.exec("UPDATE drive_items SET trashed_at=2 WHERE id='folder'");
	assert.equal(await app.getPublicDriveItem(f.db, "tok"), null);
	assert.deepEqual(await shared(), []);
	f.DB.db.exec("UPDATE drive_items SET trashed_at=NULL WHERE id='folder'; UPDATE users SET disabled=1 WHERE id='owner'");
	assert.equal(await app.getPublicDriveItem(f.db, "tok"), null);
});
