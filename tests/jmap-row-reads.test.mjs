import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// A JMAP client asks for Mailbox/get on every poll. On D1 each grouped count scan is billed per message
// read, so an idle account must be answered from memory, and any write, label change included, must
// make the next answer fresh.
const directory = mkdtempSync(join(process.cwd(), 'node_modules', 'jmap-row-reads-'));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({ stdin: { contents: `
 export {SqliteDatabase} from './server/runtime/sqlite-database';
 export {applyMigrations} from './server/runtime/migrate';
 export {getDb} from './src/db';
 export {mailboxGet} from './src/lib/jmap/mailboxes';
 export {emailGet} from './src/lib/jmap/emails';
`, resolveDir: process.cwd() }, outfile: join(directory, 'app.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external', tsconfig: 'tsconfig.json', alias: { 'next/headers': 'next/headers.js', 'next/server': 'next/server.js', 'cloudflare:workers': './server/runtime/cloudflare-workers.ts' }, logLevel: 'silent' });
const app = await import(pathToFileURL(join(directory, 'app.mjs')).href);

async function fixture(t) {
	const DB = new app.SqliteDatabase(':memory:');
	t.after(() => DB.db.close());
	await app.applyMigrations(DB, join(process.cwd(), 'drizzle/migrations'));
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,role,created_at) VALUES('owner','owner@one.test','hash','Owner','admin',1);
	INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES('one','owner','one.test','zone','active',1);
	INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES('box','owner','one','owner','personal',1),('other','owner','one','other','personal',1);
	INSERT INTO folders(id,user_id,mailbox_id,name,created_at) VALUES('work','owner','box','Work',1);`);
	const insert = DB.db.prepare(`INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,status,read,created_at) VALUES(?,'owner',?,'inbound','a@one.test','owner@one.test',?,?,1)`);
	DB.db.transaction(() => { for (let i = 0; i < 3000; i++) insert.run('m' + i, i % 100 === 0 ? 'other' : 'box', i % 3 ? 'archived' : 'received', i % 7 ? 1 : 0); })();
	const scans = [], prepare = DB.prepare.bind(DB);
	DB.prepare = (sql) => { if (/from mail_count_groups|group by "messages"\."mailbox_id"/i.test(sql)) scans.push(sql); return prepare(sql); };
	const env = { DB };
	const ctx = { env, db: app.getDb(env), auth: { userId: 'owner', email: 'owner@one.test', scopes: ['jmap'], mailboxIds: null, user: { id: 'owner', email: 'owner@one.test', role: 'admin' } }, accountId: 'owner', origin: 'https://mail.test', createdIds: {} };
	return { DB, ctx, scans };
}

const counts = (result) => Object.fromEntries(result.list.map((mailbox) => [mailbox.id, [mailbox.totalEmails, mailbox.unreadEmails]]));

test('an idle poll is answered without scanning messages; any write makes it fresh', async (t) => {
	const f = await fixture(t);
	const first = await app.mailboxGet(f.ctx, {});
	assert.equal(f.scans.length, 1, 'one summary lookup for messages and labels');
	const again = await app.mailboxGet(f.ctx, {});
	assert.equal(f.scans.length, 1, 'nothing was written: no new scan');
	assert.deepEqual(counts(again), counts(first));
	assert.equal(again.state, first.state);

	f.DB.db.exec("UPDATE messages SET read=1 WHERE id='m7'");
	const afterRead = await app.mailboxGet(f.ctx, {});
	assert.equal(f.scans.length, 2);
	assert.notDeepEqual(counts(afterRead), counts(first));

	// A label is not a message write and leaves the JMAP revision alone, but the change log sees it.
	f.DB.db.exec("INSERT INTO message_labels(message_id,folder_id) VALUES('m1','work')");
	const labelled = await app.mailboxGet(f.ctx, {});
	assert.equal(f.scans.length, 3);
	const work = labelled.list.find((mailbox) => mailbox.id.endsWith('~f~work'));
	assert.equal(work.totalEmails, 1);
	// The cached answer equals a fresh one.
	f.scans.length = 0;
	const cached = await app.mailboxGet(f.ctx, {});
	assert.equal(f.scans.length, 0);
	assert.deepEqual(counts(cached), counts(labelled));
});

test('a snooze that ends shows in the inbox count without any write', async (t) => {
	const f = await fixture(t);
	const until = Math.floor(Date.now() / 1000) + 2;
	f.DB.db.prepare('UPDATE messages SET snoozed_until=? WHERE id=?').run(until, 'm3');
	const inbox = (result) => result.list.find((mailbox) => mailbox.id === 'box~inbox').totalEmails;
	const before = inbox(await app.mailboxGet(f.ctx, {}));
	t.mock.timers.enable({ apis: ['Date'], now: (until + 5) * 1000 });
	const later = inbox(await app.mailboxGet(f.ctx, {}));
	assert.equal(f.scans.length, 1, 'served from memory');
	assert.equal(later, before + 1, 'the rows are folded with the current time');
});

test('Email/get reads messages by primary key and keeps the mailbox scope', async (t) => {
	const f = await fixture(t);
	const statements = [], prepare = f.DB.prepare;
	f.DB.prepare = (sql) => { statements.push(sql); return prepare(sql); };
	f.ctx.auth = { ...f.ctx.auth, mailboxIds: ['box'] };
	const result = await app.emailGet(f.ctx, { ids: ['m1', 'm100', 'missing'], properties: ['id'] });
	assert.deepEqual(result.list.map((email) => email.id), ['m1']);
	assert.deepEqual(result.notFound.sort(), ['m100', 'missing'], 'a message of a mailbox the key does not reach is not found');
	const load = statements.find((sql) => /from "messages" where "messages"\."id" in/.test(sql));
	const plan = f.DB.db.prepare('EXPLAIN QUERY PLAN ' + load).all('m1', 'm100', 'missing').map((row) => row.detail).join('\n');
	assert.match(plan, /USING INDEX sqlite_autoindex_messages_1 \(id=\?\)/);
});
