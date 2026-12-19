// Nightly cleanup of old shared links and abandoned uploads, over local SQLite with the real migrations.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = process.cwd(), dir = mkdtempSync(join(root, 'node_modules', 'shared-link-retention-'));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({
	stdin: { contents: `
		export {SqliteDatabase} from './server/runtime/sqlite-database';
		export {applyMigrations} from './server/runtime/migrate';
		export {runSharedLinkRetention} from './src/lib/email/shared-link-retention';
		export {workerTasks} from './src/lib/maintenance/schedule';
	`, resolveDir: root },
	outfile: join(dir, 'entry.mjs'), bundle: true, format: 'esm', platform: 'node', packages: 'external', tsconfig: 'tsconfig.json',
	alias: { 'cloudflare:workers': './server/runtime/cloudflare-workers.ts', 'next/headers': 'next/headers.js', 'next/server': 'next/server.js' },
	logLevel: 'silent',
});
const app = await import(pathToFileURL(join(dir, 'entry.mjs')).href);
const DAY = 86_400, HOUR = 3600, now = Math.floor(Date.now() / 1000);

async function fixture(t) {
	const DB = new app.SqliteDatabase(':memory:');
	t.after(() => DB.db.close());
	await app.applyMigrations(DB, join(root, 'drizzle/migrations'));
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,role,created_at) VALUES('owner','owner@example.test','x','Owner','user',1);
	INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES('domain','owner','example.test','zone','active',1);
	INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES('box','owner','domain','owner','personal',1);`);
	const aborted = [];
	const BUCKET = { resumeMultipartUpload: (key, id) => ({ abort: async () => { aborted.push([key, id]); } }) };
	return { env: { DB, BUCKET }, DB, aborted, all: (sql, ...a) => DB.db.prepare(sql).all(...a) };
}
function addLink(f, id, expiresAt, revokedAt = null) {
	f.DB.db.prepare(`INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,status,created_at) VALUES(?,?,?,?,?,?,?,?)`).run(`m-${id}`, 'owner', 'box', 'outbound', 'o@example.test', 'x@y.test', 'sent', 1);
	f.DB.db.prepare(`INSERT INTO message_attachments(id,message_id,r2_key,filename,content_type,size,delivery,created_at) VALUES(?,?,?,?,?,?,?,?)`).run(`a-${id}`, `m-${id}`, `attachments/${id}`, 'f.bin', 'application/octet-stream', 9e6, 'link', 1);
	f.DB.db.prepare(`INSERT INTO shared_links(id,token,message_id,created_by,expires_at,revoked_at,created_at) VALUES(?,?,?,?,?,?,?)`).run(id, `tok-${id}`, `m-${id}`, 'owner', expiresAt, revokedAt, 1);
	f.DB.db.prepare(`INSERT INTO shared_link_files(link_id,attachment_id) VALUES(?,?)`).run(id, `a-${id}`);
}

test('a link expired 91 days ago is deleted, one expired 89 days ago stays', async t => {
	const f = await fixture(t);
	addLink(f, 'old', now - 91 * DAY);
	addLink(f, 'recent', now - 89 * DAY);
	addLink(f, 'revoked-late', now - 200 * DAY, now - 10 * DAY);
	addLink(f, 'revoked-old', now - 200 * DAY, now - 95 * DAY);
	await app.runSharedLinkRetention(f.env);
	assert.deepEqual(f.all('SELECT id FROM shared_links ORDER BY id').map(r => r.id), ['recent', 'revoked-late']);
	assert.deepEqual(f.all('SELECT link_id FROM shared_link_files ORDER BY link_id').map(r => r.link_id), ['recent', 'revoked-late']);
	assert.equal(f.all('SELECT id FROM message_attachments').length, 4, 'the files stay with the sent message');
});

test('one run deletes at most 500 links', async t => {
	const f = await fixture(t);
	for (let i = 0; i < 502; i++) addLink(f, `l${i}`, now - 100 * DAY);
	await app.runSharedLinkRetention(f.env);
	assert.equal(f.all('SELECT id FROM shared_links').length, 2);
	await app.runSharedLinkRetention(f.env);
	assert.equal(f.all('SELECT id FROM shared_links').length, 0);
});

test('an upload untouched for 25 hours is aborted, one from 23 hours ago stays', async t => {
	const f = await fixture(t);
	f.DB.db.exec(`INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,status,created_at) VALUES('draft','owner','box','outbound','o@example.test','x@y.test','draft',1)`);
	const ins = f.DB.db.prepare(`INSERT INTO attachment_uploads(id,message_id,filename,content_type,size,r2_key,upload_id,part_size,fingerprint,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
	ins.run('stale', 'draft', 'a', 'x/y', 9e6, 'k-stale', 'u-stale', 1, 'f1', 1, now - 25 * HOUR);
	ins.run('fresh', 'draft', 'b', 'x/y', 9e6, 'k-fresh', 'u-fresh', 1, 'f2', 1, now - 23 * HOUR);
	await app.runSharedLinkRetention(f.env);
	assert.deepEqual(f.all('SELECT id FROM attachment_uploads').map(r => r.id), ['fresh']);
	assert.deepEqual(f.aborted, [['k-stale', 'u-stale']]);
});

test('workerTasks at 02:40 UTC includes runSharedLinkRetention', () => {
	const at = m => new Date(Date.UTC(2026, 11, 1, 2, m));
	assert.ok(app.workerTasks('*/5 * * * *', at(40)).includes('runSharedLinkRetention'));
	assert.ok(!app.workerTasks('*/5 * * * *', at(35)).includes('runSharedLinkRetention'));
});
