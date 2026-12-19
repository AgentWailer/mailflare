// Shared download links for large files: the 0092 tables and the link core
// (src/lib/email/shared-links*.ts, large-file-policy.ts) over local SQLite with the real migrations.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = process.cwd(), dir = mkdtempSync(join(root, 'node_modules', 'shared-links-'));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({
	stdin: { contents: `
		export {SqliteDatabase} from './server/runtime/sqlite-database';
		export {applyMigrations} from './server/runtime/migrate';
		export * from './src/lib/email/shared-links';
		export * from './src/lib/email/shared-links-utils';
		export * from './src/lib/email/large-file-policy';
		export {assertBackupTablesCoverDatabase} from './src/lib/backups/export';
	`, resolveDir: root },
	outfile: join(dir, 'entry.mjs'), bundle: true, format: 'esm', platform: 'node', packages: 'external', tsconfig: 'tsconfig.json',
	alias: { 'cloudflare:workers': './server/runtime/cloudflare-workers.ts' },
	logLevel: 'silent',
});
const app = await import(pathToFileURL(join(dir, 'entry.mjs')).href);

async function fixture(t) {
	const DB = new app.SqliteDatabase(':memory:');
	t.after(() => DB.db.close());
	await app.applyMigrations(DB, join(root, 'drizzle/migrations'));
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,role,created_at) VALUES('owner','owner@example.test','x','Owner','user',1);
	INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES('domain','owner','example.test','zone','active',1);
	INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES('box','owner','domain','owner','personal',1);
	INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,status,created_at) VALUES
		('sent','owner','box','outbound','Owner <owner@example.test>','maya@partner.test','sent',1);
	INSERT INTO message_attachments(id,message_id,r2_key,filename,content_type,size,delivery,created_at) VALUES
		('video','sent','attachments/sent/video','Film.mp4','video/mp4',3000000000,'link',1),
		('pdf','sent','attachments/sent/pdf','Plan.pdf','application/pdf',9000000,'link',1);`);
	return { env: { DB }, DB, row: (sql, ...args) => DB.db.prepare(sql).get(...args), all: (sql, ...args) => DB.db.prepare(sql).all(...args) };
}

test('migration 0092 adds delivery with default attached', async t => {
	const f = await fixture(t);
	f.DB.db.exec(`INSERT INTO message_attachments(id,message_id,r2_key,filename,content_type,size,created_at) VALUES ('small','sent','attachments/sent/small','a.txt','text/plain',5,1)`);
	assert.equal(f.row('SELECT delivery FROM message_attachments WHERE id=?', 'small').delivery, 'attached');
	for (const table of ['shared_links', 'shared_link_files', 'message_linked_files', 'attachment_uploads', 'attachment_upload_parts']) {
		assert.ok(f.row(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`, table), table);
	}
	// A backup refuses to run while a table is neither backed up nor declared transient.
	await app.assertBackupTablesCoverDatabase(f.DB);
});

test('ensureSharedLink is idempotent per message', async t => {
	const f = await fixture(t);
	const first = await app.ensureSharedLink(f.env, { messageId: 'sent', userId: 'owner', attachmentIds: ['video'], expiryDays: 7 });
	const second = await app.ensureSharedLink(f.env, { messageId: 'sent', userId: 'owner', attachmentIds: ['video', 'pdf'], expiryDays: 90 });
	assert.equal(second.token, first.token);
	assert.equal(second.expiresAt.getTime(), first.expiresAt.getTime(), 'the first expiry stays');
	const days = (first.expiresAt.getTime() - Date.now()) / 86_400_000;
	assert.ok(days > 6.99 && days <= 7, String(days));
	assert.equal(f.row('SELECT count(*) AS n FROM shared_links').n, 1);
	assert.deepEqual(f.all('SELECT attachment_id FROM shared_link_files ORDER BY attachment_id').map(row => row.attachment_id), ['pdf', 'video']);
	const summary = await app.getSharedLinkSummary(f.env, 'sent', 'https://files.example.test');
	assert.equal(summary.url, `https://files.example.test/d/${first.token}`);
	assert.equal(summary.revokedAt, null);
	assert.deepEqual(summary.files.map(file => [file.attachmentId, file.filename, file.size, file.downloadCount]).sort(),
		[['pdf', 'Plan.pdf', 9000000, 0], ['video', 'Film.mp4', 3000000000, 0]]);
	assert.equal(await app.getSharedLinkSummary(f.env, 'missing', 'https://files.example.test'), null);
});

test('the summary names each file\'s type, and the risk of a flagged one, so the reader can warn before a download', async t => {
	const f = await fixture(t);
	f.DB.db.exec(`INSERT INTO message_attachments(id,message_id,r2_key,filename,content_type,size,delivery,created_at) VALUES
		('setup','sent','attachments/sent/setup','Setup.exe','application/octet-stream',40000000,'link',1),
		('archive','sent','attachments/sent/archive','Fotos.zip','application/zip',90000000,'link',1);`);
	await app.ensureSharedLink(f.env, { messageId: 'sent', userId: 'owner', attachmentIds: ['video', 'setup', 'archive'], expiryDays: 30 });
	const files = Object.fromEntries((await app.getSharedLinkSummary(f.env, 'sent', 'https://files.example.test')).files.map(file => [file.attachmentId, file]));
	assert.equal(files.video.type, 'video/mp4');
	assert.equal(files.video.risk, undefined, 'a harmless file carries no risk');
	assert.equal(files.setup.risk.level, 'blocked');
	assert.deepEqual(files.setup.risk.reasons.map(reason => reason.code), ['runs-code']);
	assert.equal(files.archive.risk.level, 'warning');
	assert.deepEqual(files.archive.risk.reasons.map(reason => reason.code), ['archive'], 'an archive is checked when it is opened');
});

test('token is 43 base64url characters and unique over 1000 draws', () => {
	const tokens = new Set();
	for (let index = 0; index < 1000; index += 1) {
		const token = app.newLinkToken();
		assert.match(token, /^[A-Za-z0-9_-]{43}$/);
		tokens.add(token);
	}
	assert.equal(tokens.size, 1000);
	assert.equal(app.sharedLinkUrl('https://files.example.test', 'abc'), 'https://files.example.test/d/abc');
});

test('resolveSharedLink serves a live link and counts downloads', async t => {
	const f = await fixture(t);
	const { token } = await app.ensureSharedLink(f.env, { messageId: 'sent', userId: 'owner', attachmentIds: ['video', 'pdf'], expiryDays: 30 });
	f.DB.db.exec(`UPDATE message_attachments SET trashed_at=1 WHERE id='pdf'`);
	const resolved = await app.resolveSharedLink(f.env, token);
	assert.equal(resolved.senderAddress, 'owner@example.test');
	assert.equal(resolved.link.messageId, 'sent');
	assert.deepEqual(resolved.files.map(file => file.attachmentId), ['video'], 'a trashed attachment is left out');
	assert.deepEqual({ ...resolved.files[0] }, { attachmentId: 'video', filename: 'Film.mp4', size: 3000000000, contentType: 'video/mp4', r2Key: 'attachments/sent/video', downloadCount: 0 });
	await app.recordDownload(f.env, resolved.link.id, 'video');
	await app.recordDownload(f.env, resolved.link.id, 'video');
	const counted = f.row(`SELECT download_count, last_downloaded_at FROM shared_link_files WHERE attachment_id='video'`);
	assert.equal(counted.download_count, 2);
	assert.ok(counted.last_downloaded_at > 0);
	assert.equal(await app.resolveSharedLink(f.env, 'unknown-token'), null);
});

test('resolveSharedLink refuses expired, revoked, trash, spam and disabled mailbox', async t => {
	const cases = {
		expired: db => db.exec(`UPDATE shared_links SET expires_at=${Math.floor(Date.now() / 1000) - 1}`),
		revoked: async (_db, env) => assert.equal(await app.revokeSharedLink(env, 'sent'), true),
		trash: db => db.exec(`UPDATE messages SET status='trash'`),
		spam: db => db.exec(`UPDATE messages SET status='spam'`),
		'disabled mailbox': db => db.exec(`UPDATE mailboxes SET disabled=1`),
	};
	for (const [name, apply] of Object.entries(cases)) {
		await t.test(name, async t => {
			const f = await fixture(t);
			const { token } = await app.ensureSharedLink(f.env, { messageId: 'sent', userId: 'owner', attachmentIds: ['video'], expiryDays: 30 });
			assert.ok(await app.resolveSharedLink(f.env, token), 'live before');
			await apply(f.DB.db, f.env);
			assert.equal(await app.resolveSharedLink(f.env, token), null);
		});
	}
});

test('revokeSharedLink ends a link once and reports a missing one', async t => {
	const f = await fixture(t);
	assert.equal(await app.revokeSharedLink(f.env, 'sent'), false);
	await app.ensureSharedLink(f.env, { messageId: 'sent', userId: 'owner', attachmentIds: ['video'], expiryDays: 30 });
	assert.equal(await app.revokeSharedLink(f.env, 'sent'), true);
	assert.equal(await app.revokeSharedLink(f.env, 'sent'), false, 'already ended');
	assert.ok((await app.getSharedLinkSummary(f.env, 'sent', 'https://files.example.test')).revokedAt instanceof Date);
});

test('a forward link stops serving a file whose original is trashed, and loses it when the original is deleted', async t => {
	const f = await fixture(t);
	f.DB.db.exec(`INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,status,created_at) VALUES
		('forward','owner','box','outbound','owner@example.test','lea@partner.test','sent',2);
	INSERT INTO message_linked_files(message_id,attachment_id,created_at) VALUES ('forward','video',2);`);
	const { token } = await app.ensureSharedLink(f.env, { messageId: 'forward', userId: 'owner', attachmentIds: ['video'], expiryDays: 30 });
	assert.deepEqual((await app.resolveSharedLink(f.env, token)).files.map(file => file.attachmentId), ['video']);
	f.DB.db.exec(`UPDATE messages SET status='trash' WHERE id='sent'`);
	assert.deepEqual((await app.resolveSharedLink(f.env, token)).files, [], 'the original in trash ends access to its file');
	f.DB.db.exec(`DELETE FROM messages WHERE id='sent'`);
	assert.equal(f.row('SELECT count(*) AS n FROM shared_link_files').n, 0);
	assert.equal(f.row('SELECT count(*) AS n FROM message_linked_files').n, 0);
});

test('a link never serves a file of an unrelated message', async t => {
	const f = await fixture(t);
	f.DB.db.exec(`INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,status,created_at) VALUES
		('other','owner','box','inbound','stranger@else.test','owner@example.test','received',2);
	INSERT INTO message_attachments(id,message_id,r2_key,filename,content_type,size,created_at) VALUES
		('private','other','attachments/other/private','Vertrag.pdf','application/pdf',1000,2);`);
	const { token } = await app.ensureSharedLink(f.env, { messageId: 'sent', userId: 'owner', attachmentIds: ['video', 'private'], expiryDays: 30 });
	assert.deepEqual(f.all('SELECT attachment_id FROM shared_link_files').map(row => row.attachment_id), ['video'], 'ensure drops a file of another message');
	// Even a row written past ensureSharedLink does not make the file resolvable.
	f.DB.db.exec(`INSERT INTO shared_link_files(link_id,attachment_id) SELECT id,'private' FROM shared_links`);
	assert.deepEqual((await app.resolveSharedLink(f.env, token)).files.map(file => file.attachmentId), ['video']);
});

test('ensureSharedLink does not trust expiryDays', async t => {
	const f = await fixture(t);
	const { expiresAt } = await app.ensureSharedLink(f.env, { messageId: 'sent', userId: 'owner', attachmentIds: ['video'], expiryDays: 0 });
	const days = (expiresAt.getTime() - Date.now()) / 86_400_000;
	assert.ok(days > 29.99 && days <= 30, String(days));
});

test('deleting the message cascades link and files', async t => {
	const f = await fixture(t);
	assert.equal(f.row('PRAGMA foreign_keys').foreign_keys, 1, 'the harness enforces foreign keys');
	await app.ensureSharedLink(f.env, { messageId: 'sent', userId: 'owner', attachmentIds: ['video', 'pdf'], expiryDays: 30 });
	f.DB.db.exec(`INSERT INTO attachment_uploads(id,message_id,filename,content_type,size,r2_key,upload_id,part_size,fingerprint,created_at,updated_at)
		VALUES ('up','sent','Big.zip','application/zip',100000000,'attachments/sent/up','mpu',67108864,'fp',1,1);
	INSERT INTO attachment_upload_parts(upload_id,part_number,etag) VALUES ('up',1,'etag-1');`);
	f.DB.db.exec(`DELETE FROM messages WHERE id='sent'`);
	for (const table of ['shared_links', 'shared_link_files', 'message_attachments', 'attachment_uploads', 'attachment_upload_parts']) {
		assert.equal(f.row(`SELECT count(*) AS n FROM ${table}`).n, 0, table);
	}
});

test('normalizeExpiryDays maps 7/30/90 and falls back to 30 for 1, "x", undefined', () => {
	assert.deepEqual([7, 30, 90, '7', '90'].map(app.normalizeExpiryDays), [7, 30, 90, 7, 90]);
	assert.deepEqual([1, 'x', undefined, null, 31, 7.5].map(app.normalizeExpiryDays), [30, 30, 30, 30, 30, 30]);
	assert.deepEqual(app.LINK_EXPIRY_DAYS, [7, 30, 90]);
	assert.equal(app.DEFAULT_LINK_EXPIRY_DAYS, 30);
	assert.equal(app.LINK_FILE_MAX_BYTES, 5_000_000_000);
	assert.equal(app.LINK_MESSAGE_MAX_BYTES, 10_000_000_000);
	assert.equal(app.LINK_UPLOAD_THRESHOLD_BYTES, 8_000_000);
	assert.equal(app.LINK_UPLOAD_ABANDON_MS, 86_400_000);
});

test('getFilesOrigin rejects http on a public host and strips a trailing slash', () => {
	assert.equal(app.getFilesOrigin({ FILES_ORIGIN: 'https://files.example.test/' }), 'https://files.example.test');
	assert.equal(app.getFilesOrigin({ FILES_ORIGIN: ' https://files.example.test ' }), 'https://files.example.test');
	assert.equal(app.getFilesOrigin({ FILES_ORIGIN: 'http://files.example.test' }), null);
	assert.equal(app.getFilesOrigin({ FILES_ORIGIN: 'http://localhost:8787/' }), 'http://localhost:8787');
	assert.equal(app.getFilesOrigin({ FILES_ORIGIN: 'http://127.0.0.1:8787' }), 'http://127.0.0.1:8787');
	assert.equal(app.getFilesOrigin({ FILES_ORIGIN: 'ftp://files.example.test' }), null);
	assert.equal(app.getFilesOrigin({ FILES_ORIGIN: 'not a url' }), null);
	assert.equal(app.getFilesOrigin({ FILES_ORIGIN: '' }), null);
	assert.equal(app.getFilesOrigin({}), null);
});
