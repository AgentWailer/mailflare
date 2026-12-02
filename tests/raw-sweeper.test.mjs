import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const directory = mkdtempSync(join(process.cwd(), 'node_modules', 'raw-sweeper-'));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({ stdin: { contents: `
 export {SqliteDatabase} from './server/runtime/sqlite-database';
 export {applyMigrations} from './server/runtime/migrate';
 export {FileBucket} from './server/runtime/file-bucket';
 export {sweepOrphanedRawMail, isRawSweepSlot, RAW_SWEEP_CURSOR_KEY, RAW_SWEEP_SAFE_AGE_MS} from './src/lib/email/raw-sweeper';
`, resolveDir: process.cwd() }, outfile: join(directory, 'app.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external', tsconfig: 'tsconfig.json', alias: { 'next/server': 'next/server.js', 'cloudflare:workers': './server/runtime/cloudflare-workers.ts' }, logLevel: 'silent' });
const app = await import(pathToFileURL(join(directory, 'app.mjs')).href);

const DAY = 86_400_000;
const now = new Date('2026-12-02T14:00:00Z');

/** The R2 calls the sweeper makes, in key order like R2, counting list operations. */
function memoryBucket() {
	const objects = new Map();
	const calls = { list: 0, deleted: [] };
	return {
		objects, calls,
		add(key, uploaded) { objects.set(key, { key, size: 10, uploaded: new Date(uploaded), text: '' }); },
		async list({ prefix = '', startAfter, limit = 1000 }) {
			calls.list++;
			const keys = [...objects.keys()].filter((key) => key.startsWith(prefix) && (!startAfter || key > startAfter)).sort();
			const page = keys.slice(0, limit);
			return { objects: page.map((key) => objects.get(key)), truncated: keys.length > limit };
		},
		async get(key) { const object = objects.get(key); return object ? { text: async () => object.text } : null; },
		async put(key, value) { objects.set(key, { key, size: value.length, uploaded: new Date(), text: value }); },
		async delete(keys) { for (const key of [keys].flat()) { calls.deleted.push(key); objects.delete(key); } },
	};
}

async function fixture(t) {
	const DB = new app.SqliteDatabase(':memory:');
	t.after(() => DB.db.close());
	await app.applyMigrations(DB, join(process.cwd(), 'drizzle/migrations'));
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,created_at) VALUES('owner','owner@example.test','hash','Owner',1);
	INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES('domain','owner','example.test','manual','active',1);
	INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES('box','owner','domain','owner','personal',1);`);
	const insert = DB.db.prepare(`INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,status,raw_r2_key,created_at) VALUES(?,'owner','box','inbound','a@example.test','owner@example.test','archived',?,1)`);
	const bucket = memoryBucket();
	/** A raw object that arrived `age` ms before now, optionally stored as a message. */
	const raw = (age, { stored = true, id = bucket.objects.size } = {}) => {
		const time = now.getTime() - age, key = `inbound/${time}-${id}.eml`;
		bucket.add(key, time);
		if (stored) insert.run('m' + id, key);
		return key;
	};
	const queries = [], prepare = DB.prepare.bind(DB);
	DB.prepare = (sql) => { queries.push(sql); return prepare(sql); };
	return { DB, env: { DB, BUCKET: bucket }, bucket, raw, queries };
}

test('deletes only old raw mail no message refers to, and continues where it stopped', async (t) => {
	const f = await fixture(t);
	const kept = Array.from({ length: 30 }, (_, i) => f.raw(20 * DAY + i));
	const lost = [f.raw(30 * DAY, { stored: false }), f.raw(16 * DAY, { stored: false })];
	const young = f.raw(app.RAW_SWEEP_SAFE_AGE_MS - DAY, { stored: false });
	const queued = f.raw(DAY, { stored: false });
	f.bucket.add('inbound/legacy-name.eml', now.getTime() - 40 * DAY);
	f.bucket.add('attachments/old.bin', now.getTime() - 40 * DAY);

	assert.deepEqual(await app.sweepOrphanedRawMail(f.env, now), { examined: 32, removed: 2 });
	assert.deepEqual(f.bucket.calls.deleted.sort(), lost.sort());
	for (const key of [...kept, young, queued, 'inbound/legacy-name.eml', 'attachments/old.bin']) assert.ok(f.bucket.objects.has(key), key);
	assert.ok(f.queries.some((sql) => sql.includes('indexed by messages_raw_r2_key_idx')), 'lookups use the raw key index');

	// The next day only what has come of age since is examined.
	const lookups = f.queries.length;
	assert.deepEqual(await app.sweepOrphanedRawMail(f.env, now), { examined: 0, removed: 0 });
	assert.equal(f.queries.filter((sql, index) => index >= lookups && sql.includes('raw_r2_key')).length, 0);
	const later = new Date(now.getTime() + 2 * DAY);
	// Two days on, the message that was too young is old enough; the one still queued is not.
	assert.deepEqual(await app.sweepOrphanedRawMail(f.env, later), { examined: 1, removed: 1 });
	assert.ok(!f.bucket.objects.has(young) && f.bucket.objects.has(queued));
});

test('the walk is bounded per run and resumes after the last examined key', async (t) => {
	const f = await fixture(t);
	f.DB.db.transaction(() => { for (let i = 0; i < 10_500; i++) f.raw(100 * DAY - i * 1000, { id: 100_000 + i }); })();
	const lost = f.raw(30 * DAY, { stored: false });
	const first = await app.sweepOrphanedRawMail(f.env, now);
	assert.deepEqual(first, { examined: 10_000, removed: 0 });
	assert.equal(f.bucket.calls.list, 10, 'at most ten list operations per run');
	const second = await app.sweepOrphanedRawMail(f.env, now);
	assert.deepEqual(second, { examined: 501, removed: 1 });
	assert.ok(!f.bucket.objects.has(lost));
});

test('a run that finds mostly unreferenced mail deletes nothing', async (t) => {
	const f = await fixture(t);
	// As if the database were being restored, or the wrong one bound.
	for (let i = 0; i < 80; i++) f.raw(20 * DAY + i, { stored: false });
	const warn = t.mock.method(console, 'warn', () => {});
	assert.deepEqual(await app.sweepOrphanedRawMail(f.env, now), { examined: 80, removed: 0, refused: true });
	assert.equal(f.bucket.calls.deleted.length, 0);
	assert.equal(warn.mock.callCount(), 1);
	assert.ok(!f.bucket.objects.has(app.RAW_SWEEP_CURSOR_KEY), 'the same objects are examined again next time');
});

test('nothing is swept while a backup lists the live objects', async (t) => {
	const f = await fixture(t);
	f.raw(20 * DAY, { stored: false });
	f.DB.db.exec("INSERT INTO backups(id,status,trigger,created_at) VALUES('b','running','manual',1)");
	assert.deepEqual(await app.sweepOrphanedRawMail(f.env, now), { examined: 0, removed: 0, skipped: true });
	assert.equal(f.bucket.calls.list, 0);
	assert.ok(!app.isRawSweepSlot(new Date('2026-12-02T02:00:00Z')), 'not with the 02:00 backup');
	assert.ok(app.isRawSweepSlot(new Date('2026-12-02T14:00:00Z')) && !app.isRawSweepSlot(new Date('2026-12-02T14:05:00Z')), 'once on the five-minute cron');
});

test('the self-hosted file bucket lists in key order after a key', async (t) => {
	const root = mkdtempSync(join(directory, 'bucket-'));
	const bucket = new app.FileBucket(root);
	for (const key of ['inbound/3.eml', 'inbound/1.eml', 'inbound/2.eml', 'drive/x.bin']) await bucket.put(key, 'x');
	const page = await bucket.list({ prefix: 'inbound/', startAfter: 'inbound/1.eml', limit: 1 });
	assert.deepEqual(page.objects.map((object) => object.key), ['inbound/2.eml']);
	assert.equal(page.truncated, true);
	assert.ok(page.objects[0].uploaded instanceof Date);
	assert.deepEqual((await bucket.list({ prefix: 'inbound/', startAfter: 'inbound/2.eml' })).objects.map((object) => object.key), ['inbound/3.eml']);
});
