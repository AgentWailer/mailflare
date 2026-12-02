import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { build } from 'esbuild';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// The daily `PRAGMA optimize` gives D1 planner statistics it never had. The fork pins some hot
// statements with `indexed by`; everything else is left to the planner. These tests run the real
// routes against a mailbox shaped like the live one (one mailbox holding nearly all mail, threads
// almost unique, most messages labelled) and compare every plan before and after the job.
const directory = mkdtempSync(join(process.cwd(), 'node_modules', 'planner-statistics-'));
after(() => rmSync(directory, { recursive: true, force: true }));
writeFileSync(join(directory, 'headers.mjs'), 'export async function cookies(){return {get:()=>undefined};}');
await build({ stdin: { contents: `
 export {SqliteDatabase} from './server/runtime/sqlite-database';
 export {applyMigrations} from './server/runtime/migrate';
 export {createSession} from './src/lib/auth/session';
 export {getDb} from './src/db';
 export {GET as list} from './src/app/api/messages/route';
 export {GET as counts} from './src/app/api/messages/counts/route';
 export {GET as detail} from './src/app/api/messages/[messageId]/route';
 export {GET as thread} from './src/app/api/messages/[messageId]/thread/route';
 export {GET as sync} from './src/app/api/app/sync/route';
 export {processInboundMessage} from './src/lib/email/inbound';
 export {resolveThreadId} from './src/lib/email/threading';
 export {getMessageFolderParams} from './src/lib/messages/folder-params';
 export {refreshPlannerStatistics} from './src/lib/maintenance/planner-statistics';
`, resolveDir: process.cwd() }, outfile: join(directory, 'app.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external', tsconfig: 'tsconfig.json', alias: { 'next/headers': join(directory, 'headers.mjs'), 'next/server': 'next/server.js', 'cloudflare:workers': './server/runtime/cloudflare-workers.ts' }, logLevel: 'silent' });
const app = await import(pathToFileURL(join(directory, 'app.mjs')).href);

async function fixture(t) {
	const DB = new app.SqliteDatabase(':memory:');
	t.after(() => { DB.db.close(); delete globalThis.__mailflareNodeEnv; });
	await app.applyMigrations(DB, join(process.cwd(), 'drizzle/migrations'));
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,role,created_at) VALUES ('owner','owner@example.test','hash','Owner','admin',1);
	INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES ('domain','owner','example.test','zone','active',1);
	INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES ('box','owner','domain','owner','personal',1),('box2','owner','domain','second','personal',1);`);
	const folder = DB.db.prepare("INSERT INTO folders(id,user_id,mailbox_id,name,created_at) VALUES (?,'owner','box',?,1)");
	for (let i = 0; i < 22; i++) folder.run('f' + i, 'Label ' + i);
	const insert = DB.db.prepare(`INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,subject,snippet,text_body,html_body,raw_r2_key,provider_message_id,status,category,read,starred,thread_id,created_at)
		VALUES (?,'owner',?,?,?,'owner@example.test','Subject','Snippet','Body','<p>Body</p>',?,?,?,?,?,?,?,?)`);
	const label = DB.db.prepare('INSERT INTO message_labels(message_id,folder_id) VALUES (?,?)');
	const attachment = DB.db.prepare("INSERT INTO message_attachments(id,message_id,filename,content_type,size,disposition,r2_key,created_at) VALUES (?,?,'file.pdf','application/pdf',1000,'attachment',?,1)");
	// Proportions of the live installation on 2026-12-02 (counts only), scaled to 60,000 messages.
	const shape = [[52000, 'archived', 'inbound', 1, ['primary', 'promotions', 'social', 'orders', 'invoices']], [2600, 'sent', 'outbound', 1, ['primary']],
		[700, 'received', 'inbound', 0, ['promotions', 'primary', 'social', 'orders']], [200, 'draft', 'outbound', 1, ['primary']], [20, 'trash', 'inbound', 1, ['primary']], [5, 'spam', 'inbound', 1, ['primary']]];
	let n = 0;
	DB.db.transaction(() => {
		for (const [count, status, direction, read, categories] of shape) for (let i = 0; i < count; i++, n++) {
			insert.run('m' + n, n % 5000 === 0 ? 'box2' : 'box', direction, `s${n % 4000}@example${n % 700}.test`, 'inbound/' + n, `<id${n}@example.test>`,
				status, categories[i % categories.length], read, n % 9000 === 0 ? 1 : 0, n % 300 === 0 ? 't-' + (n - 1) : 't-' + n, 1_600_000_000 + n * 1000);
			if (n % 8 < 7) label.run('m' + n, 'f' + (n % 22));
			if (n % 3 === 0) label.run('m' + n, 'f' + ((n + 7) % 22));
			if (n % 12 === 0) attachment.run('a' + n, 'm' + n, 'att/' + n);
		}
	})();
	const env = { DB, MAILFLARE_RUNTIME: 'node', BUCKET: { get: async () => null, delete: async () => {} } };
	globalThis.__mailflareNodeEnv = env;
	const token = await app.createSession(env, 'owner');
	return { DB, env, token, newest: 'm' + (n - 1) };
}

/** Runs the hot paths and returns every statement they sent with the values first bound to it. */
async function hotStatements({ DB, env, token, newest }) {
	const seen = new Map(), prepare = DB.prepare.bind(DB);
	DB.prepare = (sql) => {
		const statement = prepare(sql);
		if (/^\s*select/i.test(sql) && /"?messages"?/.test(sql) && !seen.has(sql)) {
			const entry = { sql, args: [] }; seen.set(sql, entry);
			const bind = statement.bind.bind(statement);
			statement.bind = (...values) => { if (!entry.args.length) entry.args = values; return bind(...values); };
		}
		return statement;
	};
	const get = async (handler, path, params) => {
		const response = await handler(new Request('https://mailflare.test' + path, { headers: { 'X-Mailflare-Session': token } }), params && { params: Promise.resolve(params) });
		assert.equal(response.status, 200, path);
	};
	for (const folder of ['inbox', 'promotions', 'starred', 'sent', 'drafts', 'archived', 'trash', 'all']) {
		for (const group of [true, false]) {
			const params = app.getMessageFolderParams(folder);
			if (group) params.set('group', 'thread');
			await get(app.list, '/api/messages?' + params);
		}
	}
	const labelled = app.getMessageFolderParams('inbox', null, 'f3'); labelled.set('group', 'thread');
	await get(app.list, '/api/messages?' + labelled);
	await get(app.counts, '/api/messages/counts');
	await get(app.detail, `/api/messages/${newest}`, { messageId: newest });
	await get(app.thread, '/api/messages/m300/thread', { messageId: 'm300' });
	await get(app.sync, '/api/app/sync?limit=100');
	const db = app.getDb(env);
	await app.resolveThreadId(db, { mailboxId: 'box', inReplyTo: '<id300@example.test>', references: [], messageId: '<new@example.test>', senderAddress: 's300@example300.test' });
	await app.resolveThreadId(db, { mailboxId: 'box', inReplyTo: null, references: [], messageId: '<fresh@example.test>', senderAddress: 'new@example.test' });
	await app.processInboundMessage(env, { from: 's1@example1.test', to: 'owner@example.test', rawR2Key: 'inbound/5' });
	DB.prepare = prepare;
	const normalize = (value) => value instanceof Date ? Math.floor(value.getTime() / 1000) : typeof value === 'boolean' ? Number(value) : value;
	return [...seen.values()].map((entry) => ({ sql: entry.sql, args: entry.args.map(normalize) }));
}

const planOf = (DB, { sql, args }) => DB.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map((row) => row.detail).join('\n');

test('the daily statistics make no hot plan of the real routes walk the messages table, and fix the inbound thread check', async (t) => {
	const f = await fixture(t);
	const statements = await hotStatements(f);
	assert.ok(statements.length > 40, `the routes ran (${statements.length} statements)`);
	const before = statements.map((statement) => planOf(f.DB, statement));
	const ownThread = statements.findIndex((statement) => /^select "id" from "messages" where \("messages"."mailbox_id" = \? and "messages"."thread_id" = \?\) limit \?$/.test(statement.sql));
	assert.ok(ownThread >= 0, 'the inbound check whether a Message-ID already names a thread ran');
	// The problem: without statistics this check, run for every inbound message, walks the whole mailbox.
	assert.doesNotMatch(before[ownThread], /messages_thread_idx/);

	assert.equal(await app.refreshPlannerStatistics(f.env), true);
	assert.ok(f.DB.db.prepare("SELECT count(*) AS n FROM sqlite_stat1 WHERE tbl = 'messages'").get().n > 0);
	for (const withValueStatistics of [true, false]) {
		if (!withValueStatistics) {
			// D1 may be built without STAT4; the plans must also hold with sqlite_stat1 alone.
			f.DB.db.exec('DELETE FROM sqlite_stat4; ANALYZE sqlite_schema;');
		}
		const afterPlans = statements.map((statement) => planOf(f.DB, statement));
		assert.match(afterPlans[ownThread], /SEARCH messages USING (COVERING )?INDEX messages_thread_idx \(mailbox_id=\? AND thread_id=\?\)/);
		for (const [index, plan] of afterPlans.entries()) {
			const scans = (text) => text.split('\n').filter((line) => /^SCAN (messages|message_labels|message_attachments)\b/.test(line)).length;
			// Walking an index on mailbox_id alone reads the whole mailbox, which here is nearly the whole table:
			// a table scan instead reads the same rows (the unthreaded starred list, a few ms either way).
			const wholeMailbox = /^SEARCH messages USING (COVERING )?INDEX \w+ \(mailbox_id=\?\)$/m.test(before[index]) ? 1 : 0;
			assert.ok(scans(plan) <= scans(before[index]) + wholeMailbox, `full scan after statistics:\n${statements[index].sql}\nbefore:\n${before[index]}\nafter:\n${plan}`);
		}
		// Statements pinned with `indexed by` keep their index.
		for (const [index, { sql }] of statements.entries()) {
			const pinned = /indexed by (\w+)/.exec(sql)?.[1];
			if (pinned) assert.match(afterPlans[index], new RegExp(`INDEX ${pinned}\\b`), sql);
		}
	}
});

test('a database that refuses the pragma is not a failed job', async () => {
	const warn = console.warn;
	console.warn = () => {};
	try {
		assert.equal(await app.refreshPlannerStatistics({ DB: { prepare: () => ({ run: async () => { throw new Error('not authorized'); } }) } }), false);
	} finally {
		console.warn = warn;
	}
});
