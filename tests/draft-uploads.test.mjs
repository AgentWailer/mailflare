// A large file goes into a draft as a resumable multipart upload: start, raw PUT parts, complete.
// Real routes over local SQLite with the actual migrations and the self-hosted file bucket, which
// implements R2's multipart API on disk.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = process.cwd(), dir = mkdtempSync(join(root, 'node_modules', 'draft-uploads-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const auth = join(dir, 'auth.ts');
writeFileSync(auth, 'export const requireUser=async()=>globalThis.__draftUploadUser;export const getCurrentUser=requireUser;export const resolveCurrentUser=async()=>({user:globalThis.__draftUploadUser});');
await build({
	stdin: { contents: `
		export {SqliteDatabase} from './server/runtime/sqlite-database';
		export {applyMigrations} from './server/runtime/migrate';
		export {FileBucket} from './server/runtime/file-bucket';
		export {POST as createDraft} from './src/app/api/drafts/route';
		export {DELETE as deleteDraft} from './src/app/api/drafts/[id]/route';
		export {POST as startUpload} from './src/app/api/drafts/[id]/uploads/route';
		export {PUT as putPart, POST as completeUpload, DELETE as abortUpload} from './src/app/api/drafts/[id]/uploads/[uploadId]/route';
		export {abortAbandonedUploads} from './src/lib/email/attachment-uploads';
		export {DRIVE_PART_BYTES} from './src/lib/drive/utils';
	`, resolveDir: root },
	outfile: join(dir, 'entry.mjs'), bundle: true, format: 'esm', platform: 'node', packages: 'external', tsconfig: 'tsconfig.json',
	alias: { '@/lib/auth/cookies': auth, 'cloudflare:workers': './server/runtime/cloudflare-workers.ts', 'next/headers': 'next/headers.js', 'next/server': 'next/server.js' },
	logLevel: 'silent',
});
const app = await import(pathToFileURL(join(dir, 'entry.mjs')).href);
const PART = app.DRIVE_PART_BYTES;

async function fixture(t, extra = {}) {
	const DB = new app.SqliteDatabase(':memory:');
	t.after(() => DB.db.close());
	await app.applyMigrations(DB, join(root, 'drizzle/migrations'));
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,role,created_at) VALUES('owner','owner@example.test','x','Owner','user',1),('other','other@example.test','x','Other','user',1);
	INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES('domain','owner','example.test','zone','active',1);
	INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES('box','owner','domain','owner','personal',1);`);
	const bucketDir = mkdtempSync(join(dir, 'bucket-'));
	const BUCKET = new app.FileBucket(bucketDir);
	globalThis.__mailflareNodeEnv = { DB, BUCKET, FILES_ORIGIN: 'https://files.example.test', ...extra };
	globalThis.__draftUploadUser = { id: 'owner', role: 'user', email: 'owner@example.test' };
	t.after(() => { delete globalThis.__mailflareNodeEnv; delete globalThis.__draftUploadUser; rmSync(bucketDir, { recursive: true, force: true }); });
	const draftId = (await (await app.createDraft(json('POST', '/api/drafts', { mailboxId: 'box', from: 'owner@example.test', to: 'maya@partner.test', subject: 'Video', html: '<p>Hier.</p>', text: 'Hier.' }))).json()).draft.id;
	return {
		DB, BUCKET, bucketDir, draftId,
		row: (sql, ...args) => DB.db.prepare(sql).get(...args),
		rows: (sql, ...args) => DB.db.prepare(sql).all(...args),
		pendingParts: () => existsSync(join(bucketDir, '.multipart')) ? readdirSync(join(bucketDir, '.multipart')) : [],
	};
}

const json = (method, path, body) => new Request(`https://mailflare.test${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const params = (values) => ({ params: Promise.resolve(values) });
const start = (draftId, body) => app.startUpload(json('POST', `/api/drafts/${draftId}/uploads`, body), params({ id: draftId }));

// The bytes of the test file, made on the fly so no part is held in memory: byte i is i mod 251.
const CHUNK = 1024 * 1024, PATTERN = Uint8Array.from({ length: CHUNK + 251 }, (_, index) => index % 251);
function bytes(offset, length) {
	let position = offset;
	return new ReadableStream({ pull(controller) {
		const size = Math.min(CHUNK, offset + length - position);
		if (size <= 0) return controller.close();
		controller.enqueue(PATTERN.slice(position % 251, position % 251 + size));
		position += size;
	} });
}
async function digest(stream) {
	const hash = createHash('sha256');
	for await (const chunk of stream) hash.update(chunk);
	return hash.digest('hex');
}
function putPart(draftId, uploadId, part, offset, length, declared = length) {
	return app.putPart(new Request(`https://mailflare.test/api/drafts/${draftId}/uploads/${uploadId}?part=${part}`, {
		method: 'PUT', duplex: 'half', body: bytes(offset, length), headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(declared) },
	}), params({ id: draftId, uploadId }));
}
const complete = (draftId, uploadId) => app.completeUpload(json('POST', `/api/drafts/${draftId}/uploads/${uploadId}`), params({ id: draftId, uploadId }));

const SIZE = 2 * PART + 12_345;
const file = { name: 'Urlaub.mp4', size: SIZE, contentType: 'video/mp4', fingerprint: 'urlaub-1' };

test('start, three parts, complete gives one attachment row with the full bytes', async t => {
	const f = await fixture(t);
	const started = await start(f.draftId, file);
	assert.equal(started.status, 200, JSON.stringify(await started.clone().json()));
	const { id, partSize, parts, uploaded } = await started.json();
	assert.deepEqual({ partSize, parts, uploaded }, { partSize: PART, parts: 3, uploaded: [] });
	for (let part = 1; part <= 3; part += 1) {
		const offset = (part - 1) * PART;
		const answer = await putPart(f.draftId, id, part, offset, Math.min(PART, SIZE - offset));
		assert.equal(answer.status, 200, JSON.stringify(await answer.clone().json()));
		assert.equal((await answer.json()).partNumber, part);
	}
	const done = await complete(f.draftId, id);
	assert.equal(done.status, 200, JSON.stringify(await done.clone().json()));
	const { attachment } = await done.json();
	assert.deepEqual({ filename: attachment.filename, size: attachment.size, type: attachment.type, disposition: attachment.disposition }, { filename: 'Urlaub.mp4', size: SIZE, type: 'video/mp4', disposition: 'attachment' });
	assert.equal(attachment.r2Key, undefined, 'the storage key stays on the server');
	const rows = f.rows('SELECT id, filename, size, content_type, disposition, delivery, r2_key FROM message_attachments WHERE message_id=?', f.draftId);
	assert.equal(rows.length, 1);
	assert.deepEqual({ ...rows[0] }, { id: attachment.id, filename: 'Urlaub.mp4', size: SIZE, content_type: 'video/mp4', disposition: 'attachment', delivery: 'attached', r2_key: `attachments/${f.draftId}/${attachment.id}/Urlaub.mp4` });
	const object = await f.BUCKET.get(rows[0].r2_key);
	assert.equal(object.size, SIZE);
	assert.equal(await digest(object.body), await digest(bytes(0, SIZE)), 'the stored object holds the file byte for byte');
	assert.equal(f.rows('SELECT * FROM attachment_uploads').length, 0);
	assert.equal(f.rows('SELECT * FROM attachment_upload_parts').length, 0);
	assert.deepEqual(f.pendingParts(), []);
});

test('the same name, size and fingerprint resumes and reports uploaded parts', async t => {
	const f = await fixture(t);
	const { id } = await (await start(f.draftId, file)).json();
	assert.equal((await putPart(f.draftId, id, 3, 2 * PART, 12_345)).status, 200);
	const again = await start(f.draftId, file);
	assert.equal(again.status, 200);
	assert.deepEqual(await again.json(), { id, partSize: PART, parts: 3, uploaded: [3], resumed: true });
	// Another file of the same name starts its own upload.
	const other = await (await start(f.draftId, { ...file, fingerprint: 'urlaub-2' })).json();
	assert.notEqual(other.id, id);
	assert.equal(other.resumed, undefined);
	// Cancelling removes the upload and what was sent of it.
	const aborted = await app.abortUpload(json('DELETE', `/api/drafts/${f.draftId}/uploads/${other.id}`), params({ id: f.draftId, uploadId: other.id }));
	assert.equal(aborted.status, 200);
	assert.equal(f.rows('SELECT id FROM attachment_uploads').length, 1);
	assert.equal(f.pendingParts().length, 1);
});

test('a wrong part size is 400', async t => {
	const f = await fixture(t);
	const { id } = await (await start(f.draftId, file)).json();
	assert.equal((await putPart(f.draftId, id, 3, 0, 1000)).status, 400, 'the last part must be the rest of the file');
	assert.equal((await putPart(f.draftId, id, 1, 0, 1000)).status, 400, 'a part before the last must be a whole part');
	assert.equal((await putPart(f.draftId, id, 4, 0, 1000)).status, 400, 'there is no fourth part');
	assert.equal(f.rows('SELECT * FROM attachment_upload_parts').length, 0);
});

test('complete with a missing part is 409', async t => {
	const f = await fixture(t);
	const { id } = await (await start(f.draftId, file)).json();
	assert.equal((await putPart(f.draftId, id, 3, 2 * PART, 12_345)).status, 200);
	assert.equal((await complete(f.draftId, id)).status, 409);
	assert.equal(f.rows('SELECT * FROM message_attachments').length, 0);
	assert.equal(f.rows('SELECT * FROM attachment_uploads').length, 1, 'the upload can still be finished');
});

test('another user\'s draft is 404', async t => {
	const f = await fixture(t);
	const { id } = await (await start(f.draftId, file)).json();
	globalThis.__draftUploadUser = { id: 'other', role: 'user', email: 'other@example.test' };
	assert.equal((await start(f.draftId, file)).status, 404);
	assert.equal((await putPart(f.draftId, id, 3, 2 * PART, 12_345)).status, 404);
	assert.equal((await complete(f.draftId, id)).status, 404);
	assert.equal((await app.abortUpload(json('DELETE', `/api/drafts/${f.draftId}/uploads/${id}`), params({ id: f.draftId, uploadId: id }))).status, 404);
	assert.equal(f.rows('SELECT id FROM attachment_uploads').length, 1);
	// An upload is reached only through its own draft.
	globalThis.__draftUploadUser = { id: 'owner', role: 'user', email: 'owner@example.test' };
	const second = (await (await app.createDraft(json('POST', '/api/drafts', { mailboxId: 'box', from: 'owner@example.test', to: 'x@partner.test', subject: 'B', html: '', text: '' }))).json()).draft.id;
	assert.equal((await complete(second, id)).status, 404);
});

test('size over 5 GB is 413', async t => {
	const f = await fixture(t);
	assert.equal((await start(f.draftId, { ...file, size: 5_000_000_001 })).status, 413);
	assert.equal((await start(f.draftId, { ...file, size: -1 })).status, 400);
	// Ten GB of linked files per message: two of 5 GB fit, a third file over 25 MB does not.
	assert.equal((await start(f.draftId, { ...file, fingerprint: 'a', size: 5_000_000_000 })).status, 200);
	assert.equal((await start(f.draftId, { ...file, fingerprint: 'b', size: 5_000_000_000 })).status, 200);
	assert.equal((await start(f.draftId, { ...file, fingerprint: 'c', size: 30_000_000 })).status, 413);
	assert.equal(f.rows('SELECT id FROM attachment_uploads').length, 2);
});

test('without FILES_ORIGIN it is 409 LINKS_UNAVAILABLE', async t => {
	const f = await fixture(t, { FILES_ORIGIN: undefined });
	const answer = await start(f.draftId, file);
	assert.equal(answer.status, 409);
	assert.equal((await answer.json()).code, 'LINKS_UNAVAILABLE');
	assert.deepEqual(f.pendingParts(), []);
});

test('an empty file is stored at once', async t => {
	const f = await fixture(t);
	const answer = await start(f.draftId, { ...file, name: 'leer.txt', size: 0, contentType: '' });
	assert.equal(answer.status, 200);
	const { attachment } = await answer.json();
	assert.deepEqual({ filename: attachment.filename, size: attachment.size, type: attachment.type }, { filename: 'leer.txt', size: 0, type: 'application/octet-stream' });
	assert.equal(f.row('SELECT size FROM message_attachments WHERE id=?', attachment.id).size, 0);
});

test('deleting the draft aborts a pending upload and leaves no object under attachments/<draftId>/', async t => {
	const f = await fixture(t);
	const { id } = await (await start(f.draftId, file)).json();
	assert.equal((await putPart(f.draftId, id, 3, 2 * PART, 12_345)).status, 200);
	const small = await (await start(f.draftId, { ...file, name: 'leer.txt', size: 0 })).json();
	assert.ok(small.attachment);
	assert.equal(f.pendingParts().length, 1);
	const deleted = await app.deleteDraft(json('DELETE', `/api/drafts/${f.draftId}`), params({ id: f.draftId }));
	assert.equal(deleted.status, 200);
	assert.deepEqual(f.pendingParts(), [], 'the parts sent so far are gone');
	assert.deepEqual((await f.BUCKET.list({ prefix: `attachments/${f.draftId}/` })).objects, []);
	assert.equal(f.rows('SELECT * FROM attachment_uploads').length, 0);
});

test('uploads untouched for longer than the window are aborted', async t => {
	const f = await fixture(t);
	const { id } = await (await start(f.draftId, file)).json();
	assert.equal(await app.abortAbandonedUploads(globalThis.__mailflareNodeEnv, new Date(Date.now() - 60_000)), 0);
	f.DB.db.prepare('UPDATE attachment_uploads SET updated_at=? WHERE id=?').run(Math.floor(Date.now() / 1000) - 2 * 86_400, id);
	assert.equal(await app.abortAbandonedUploads(globalThis.__mailflareNodeEnv, new Date(Date.now() - 86_400_000)), 1);
	assert.equal(f.rows('SELECT * FROM attachment_uploads').length, 0);
	assert.deepEqual(f.pendingParts(), []);
});

// A pending upload as a concurrent start would leave it: only its declared size counts, nothing is written.
function insertPending(f, id, size) {
	const now = Math.floor(Date.now() / 1000);
	f.DB.db.prepare('INSERT INTO attachment_uploads(id,message_id,filename,content_type,size,r2_key,upload_id,part_size,fingerprint,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
		.run(id, f.draftId, `${id}.bin`, 'application/octet-stream', size, `attachments/${f.draftId}/${id}/${id}.bin`, `upload-${id}`, PART, id, now, now);
}

test('the 21st large file of a draft is 413', async t => {
	const f = await fixture(t);
	for (let index = 0; index < 20; index += 1) insertPending(f, `att_pending${index}`, 30_000_000);
	const answer = await start(f.draftId, file);
	assert.equal(answer.status, 413);
	assert.equal((await answer.json()).error, 'Too many large files on this message');
	assert.deepEqual(f.pendingParts(), []);
});

test('finished uploads between 8 and 25 MB count towards the 20 files and 10 GB of a draft', async t => {
	const f = await fixture(t);
	const stored = f.DB.db.prepare(`INSERT INTO message_attachments(id,message_id,filename,content_type,size,disposition,delivery,r2_key,created_at) VALUES(?,?,?,'video/mp4',?,'attachment','attached',?,1)`);
	for (let index = 0; index < 20; index += 1) stored.run(`att_done${index}`, f.draftId, `Clip-${index}.mp4`, 9_000_000, `attachments/${f.draftId}/att_done${index}/Clip-${index}.mp4`);
	const answer = await start(f.draftId, file);
	assert.equal(answer.status, 413);
	assert.equal((await answer.json()).error, 'Too many large files on this message');
	f.DB.db.prepare(`DELETE FROM message_attachments WHERE id<>'att_done0'`).run();
	f.DB.db.prepare(`UPDATE message_attachments SET size=15000000 WHERE id='att_done0'`).run();
	stored.run('att_huge', f.draftId, 'Film.mp4', 9_990_000_000, `attachments/${f.draftId}/att_huge/Film.mp4`);
	const over = await start(f.draftId, { ...file, size: 1_000_000, fingerprint: 'small' });
	assert.equal(over.status, 413, 'the 15 MB file counts towards the 10 GB');
	assert.equal((await over.json()).error, 'Linked files of this message exceed the limit');
	// A file at or under 8 MB may still go attached and is left out.
	f.DB.db.prepare(`UPDATE message_attachments SET size=8000000 WHERE id='att_done0'`).run();
	assert.equal((await start(f.draftId, { ...file, size: 1_000_000, fingerprint: 'small' })).status, 200);
	assert.equal(f.pendingParts().length, 1);
});

test('two uploads that each fit but together pass 10 GB: the second to complete is 413 and leaves nothing', async t => {
	const f = await fixture(t);
	const small = { ...file, name: 'Notiz.bin', size: 12_345, fingerprint: 'notiz' };
	const { id } = await (await start(f.draftId, small)).json();
	assert.equal((await putPart(f.draftId, id, 1, 0, 12_345)).status, 200);
	// Started meanwhile, when the first was still small enough to leave room.
	insertPending(f, 'att_concurrent', 9_999_990_000);
	const done = await complete(f.draftId, id);
	assert.equal(done.status, 413);
	assert.equal(f.rows('SELECT * FROM message_attachments').length, 0);
	assert.deepEqual(f.rows('SELECT id FROM attachment_uploads').map(row => row.id), ['att_concurrent']);
	assert.equal(f.rows('SELECT * FROM attachment_upload_parts').length, 0);
	assert.deepEqual(f.pendingParts(), [], 'the parts of the refused upload are gone');
	assert.deepEqual((await f.BUCKET.list({ prefix: `attachments/${f.draftId}/` })).objects, []);
});

test('a cancel that discards the upload while complete runs leaves no attachment row and no object', async t => {
	const f = await fixture(t);
	const small = { name: 'kurz.mp4', size: 12_345, contentType: 'video/mp4', fingerprint: 'kurz-1' };
	const { id } = await (await start(f.draftId, small)).json();
	assert.equal((await putPart(f.draftId, id, 1, 0, small.size)).status, 200);
	// The cancel's DELETE lands after complete has checked the parts: the upload row goes while the object is assembled.
	const resume = f.BUCKET.resumeMultipartUpload.bind(f.BUCKET);
	f.BUCKET.resumeMultipartUpload = (key, uploadId) => {
		const upload = resume(key, uploadId);
		const finish = upload.complete.bind(upload);
		upload.complete = async (parts) => { f.DB.db.prepare('DELETE FROM attachment_uploads WHERE id=?').run(id); return finish(parts); };
		return upload;
	};
	const done = await complete(f.draftId, id);
	assert.equal(done.status, 404, 'the upload is reported gone');
	assert.equal(f.rows('SELECT * FROM message_attachments WHERE message_id=?', f.draftId).length, 0, 'no attachment row');
	assert.deepEqual((await f.BUCKET.list({ prefix: `attachments/${f.draftId}/` })).objects, [], 'no object');
	assert.equal(f.rows('SELECT * FROM attachment_uploads').length, 0);
});

test('a cancel whose upload complete already turned into an attachment is told 404, and the attachment stays for its own removal', async t => {
	const f = await fixture(t);
	const small = { name: 'kurz.mp4', size: 12_345, contentType: 'video/mp4', fingerprint: 'kurz-2' };
	const { id } = await (await start(f.draftId, small)).json();
	assert.equal((await putPart(f.draftId, id, 1, 0, small.size)).status, 200);
	// The DELETE found the upload, then complete won: the upload row is gone before the DELETE removes it.
	const resume = f.BUCKET.resumeMultipartUpload.bind(f.BUCKET);
	f.BUCKET.resumeMultipartUpload = (key, uploadId) => {
		const upload = resume(key, uploadId);
		upload.abort = async () => {
			f.DB.db.prepare(`INSERT INTO message_attachments(id,message_id,filename,content_type,size,disposition,delivery,r2_key,created_at) VALUES(?,?,?,?,?,'attachment','attached',?,1)`)
				.run(id, f.draftId, small.name, small.contentType, small.size, key);
			f.DB.db.prepare('DELETE FROM attachment_uploads WHERE id=?').run(id);
		};
		return upload;
	};
	const aborted = await app.abortUpload(json('DELETE', `/api/drafts/${f.draftId}/uploads/${id}`), params({ id: f.draftId, uploadId: id }));
	assert.equal(aborted.status, 404, 'nothing was discarded');
	assert.equal(f.rows('SELECT id FROM message_attachments WHERE id=?', id).length, 1, 'the file the complete made is still on the draft');
});
