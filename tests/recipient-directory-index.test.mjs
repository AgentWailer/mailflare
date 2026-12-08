// The recipient directory reads the latest sent messages of one user. On the live mailbox (74,000
// messages, 3,500 of them sent) that read walked every message of the user and opened each row to
// test its direction: 6.4 s, while D1 answered nothing else. It must be answered from the partial
// index of outbound rows alone, without opening a single message row, and still find the same people.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { build } from "esbuild";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-recipient-index-"));
after(() => rmSync(directory, { recursive: true, force: true }));
writeFileSync(join(directory, "headers.mjs"), "export async function cookies() { return { get: () => undefined }; }");
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { getDb } from "./src/db/index.ts";
			export { loadRecipientDirectory } from "./src/lib/contacts/recipient-directory.ts";
		`,
		resolveDir: root,
		sourcefile: "recipient-index-entry.ts",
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

async function database(t) {
	const DB = new app.SqliteDatabase(":memory:");
	t.after(() => { DB.db.close(); delete globalThis.__mailflareNodeEnv; });
	await app.applyMigrations(DB, join(root, "drizzle/migrations"));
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
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,created_at) VALUES('u','owner@example.test','x','Owner',1),('v','other@example.test','x','Other',1);
	INSERT INTO domains(id,user_id,hostname,zone_id,created_at) VALUES('d','u','example.test','z',1);
	INSERT INTO mailboxes(id,user_id,domain_id,local_part,created_at) VALUES('box','u','d','owner',1),('other','v','d','other',1);`);
	const insert = DB.db.prepare("INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,cc_addr,subject,html_body,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
	const body = "<p>" + "x".repeat(6000) + "</p>";
	DB.db.transaction(() => {
		for (let i = 0; i < 3000; i++) insert.run(`in-${i}`, "u", "box", "inbound", `sender${i}@mail.test`, "owner@example.test", null, "Hello", body, "received", 10_000 + i);
		for (let i = 0; i < 30; i++) insert.run(`out-${i}`, "u", "box", "outbound", "owner@example.test", `friend${i % 3}@people.test`, i === 0 ? "copy@people.test" : null, "Re", body, "sent", 20_000 + i);
		insert.run("draft", "u", "box", "outbound", "owner@example.test", "unsent@people.test", null, "Draft", body, "draft", 30_000);
		insert.run("theirs", "v", "other", "outbound", "other@example.test", "stranger@people.test", null, "Theirs", body, "sent", 30_001);
	})();
	return { DB, db: app.getDb(env), statements };
}

test("the sent messages of the directory are read from the outbound index alone", async (t) => {
	const f = await database(t);
	const book = await app.loadRecipientDirectory(f.db, { id: "u", email: "owner@example.test", role: "user" });
	const emails = book.map((candidate) => candidate.email).sort();
	assert.deepEqual(emails, ["copy@people.test", "friend0@people.test", "friend1@people.test", "friend2@people.test"]);

	const sent = f.statements.find(({ sql }) => /from "messages"/.test(sql) && /"to_addr", "cc_addr", "bcc_addr"/.test(sql));
	assert(sent, "the directory reads sent messages");
	const plan = f.DB.db.prepare(`EXPLAIN QUERY PLAN ${sent.sql}`).all(...sent.values).map((row) => row.detail);
	assert(plan.some((detail) => detail.includes("COVERING INDEX messages_sent_recipients_idx")), `plan: ${plan.join(" | ")}`);
	assert(!plan.some((detail) => /SCAN messages\b/.test(detail) || detail.includes("messages_user_created_idx")), `plan: ${plan.join(" | ")}`);
});

test("a directory for one mailbox uses the same index", async (t) => {
	const f = await database(t);
	const book = await app.loadRecipientDirectory(f.db, { id: "u", email: "owner@example.test", role: "user" }, { mailboxId: "box" });
	assert.deepEqual(book.map((candidate) => candidate.email).sort(), ["copy@people.test", "friend0@people.test", "friend1@people.test", "friend2@people.test"]);
	const sent = f.statements.find(({ sql }) => /from "messages"/.test(sql) && /"to_addr", "cc_addr", "bcc_addr"/.test(sql));
	const plan = f.DB.db.prepare(`EXPLAIN QUERY PLAN ${sent.sql}`).all(...sent.values).map((row) => row.detail);
	assert(plan.some((detail) => detail.includes("COVERING INDEX messages_sent_recipients_idx")), `plan: ${plan.join(" | ")}`);
});
