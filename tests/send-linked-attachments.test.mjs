// Files too large to attach go out as one download link, for every provider. Real routes, real sendEmail,
// queue consumer and storage over local SQLite with the actual migrations; only the provider is a probe
// whose name each test chooses. A "60 MB" file is a stored row of that declared size next to a tiny object:
// the send path decides from the row, and the bucket throws if anything tries to read that object.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = process.cwd(), dir = mkdtempSync(join(root, 'node_modules', 'send-linked-attachments-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const auth = join(dir, 'auth.ts');
writeFileSync(auth, 'export const requireUser=async()=>globalThis.__linkUser;export const getCurrentUser=requireUser;export const resolveCurrentUser=async()=>({user:globalThis.__linkUser});');
// Route handlers read the language from the request's cookie, as next/headers gives it inside a request.
const headersMock = join(dir, 'headers.ts');
writeFileSync(headersMock, 'export const cookies=async()=>({get:name=>globalThis.__linkCookies?.[name]===undefined?undefined:{name,value:globalThis.__linkCookies[name]}});export const headers=async()=>new Headers(globalThis.__linkHeaders??{});');
const mocks = {
	'@/lib/email/outbound-provider': 'export const getOutboundProviderConfig=async()=>{if(globalThis.__linkProviderFailures>0){globalThis.__linkProviderFailures--;throw new Error("Synthetic provider setup failure");}return {provider:globalThis.__linkProviderName};};export const sendThroughProvider=async(_env,provider,message)=>{await globalThis.__linkBeforeSend?.();if(globalThis.__linkSendFailures>0){globalThis.__linkSendFailures--;globalThis.__linkOnSendFailure?.();throw new Error("Synthetic provider timeout");}globalThis.__linkProvider.push({provider:provider.provider,...message});return {messageId:"<provider-1@example.test>"};};',
	'@/lib/email/webhooks': 'export const dispatchWebhooks=async()=>{};',
	'@/lib/mailboxes/audit': 'export const createAuditLog=async()=>{};',
	'@/lib/contacts/gravatar': 'export const importGravatarAvatar=async()=>null;',
};
await build({
	stdin: { contents: `
		export {SqliteDatabase} from './server/runtime/sqlite-database';
		export {applyMigrations} from './server/runtime/migrate';
		export {POST as createDraft} from './src/app/api/drafts/route';
		export {POST as sendRoute} from './src/app/api/send/route';
		export {POST as cancelSchedule} from './src/app/api/messages/[messageId]/cancel-schedule/route';
		export {processOutboundQueue,sendEmail} from './src/lib/email/send';
		export {GET as getDraft} from './src/app/api/drafts/[id]/route';
		export {DELETE as deleteDraftAttachment} from './src/app/api/drafts/[id]/attachments/[attachmentId]/route';
		export {deleteMessageWithObjects} from './src/lib/email/message-cleanup';
		export {listLinkedReferenceIds} from './src/lib/email/attachments';
		export {getDb} from './src/db';
		export {handleFilesHostRequest} from './src/lib/files-host/handler';
	`, resolveDir: root },
	outfile: join(dir, 'entry.mjs'), bundle: true, format: 'esm', platform: 'node', packages: 'external', tsconfig: 'tsconfig.json',
	alias: { '@/lib/auth/cookies': auth, 'cloudflare:workers': './server/runtime/cloudflare-workers.ts', 'next/headers': headersMock, 'next/server': 'next/server.js' },
	plugins: [{ name: 'no-external-delivery', setup(b) {
		b.onResolve({ filter: /^@\/lib\/(email\/(outbound-provider|webhooks)|mailboxes\/audit|contacts\/gravatar)$/ }, args => ({ path: args.path, namespace: 'mock' }));
		b.onLoad({ filter: /.*/, namespace: 'mock' }, args => ({ contents: mocks[args.path], loader: 'js' }));
	} }],
	logLevel: 'silent',
});
const app = await import(pathToFileURL(join(dir, 'entry.mjs')).href);

const DAY = 24 * 60 * 60_000;
const FILES_ORIGIN = 'https://files.example.test';

async function fixture(t, { provider = 'resend', filesOrigin = FILES_ORIGIN } = {}) {
	const DB = new app.SqliteDatabase(':memory:');
	t.after(() => DB.db.close());
	await app.applyMigrations(DB, join(root, 'drizzle/migrations'));
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,role,created_at) VALUES('owner','owner@example.test','x','Owner','user',1);
	INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES('domain','owner','example.test','zone','active',1);
	INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES('box','owner','domain','owner','personal',1);`);
	const objects = new Map(), sent = [], queued = [], unreadable = new Set(), aborted = [];
	const env = {
		DB, FILES_ORIGIN: filesOrigin,
		OUTBOUND_QUEUE: { send: async (body, options) => { queued.push({ body, options }); } },
		BUCKET: {
			get: async key => {
				if (unreadable.has(key)) throw new Error(`linked file read into memory: ${key}`);
				return objects.has(key) ? { size: objects.get(key).byteLength, body: new Response(objects.get(key)).body, arrayBuffer: async () => objects.get(key).slice(0) } : null;
			},
			head: async key => objects.has(key) ? { size: objects.get(key).byteLength } : null,
			put: async (key, value) => { objects.set(key, value instanceof Blob || value instanceof ReadableStream ? await new Response(value).arrayBuffer() : value); },
			delete: async keys => { for (const key of [keys].flat()) objects.delete(key); },
			list: async () => ({ objects: [], truncated: false }),
			resumeMultipartUpload: (key, uploadId) => ({ abort: async () => { aborted.push({ key, uploadId }); } }),
		},
	};
	globalThis.__mailflareNodeEnv = env;
	globalThis.__linkUser = { id: 'owner', role: 'user', email: 'owner@example.test' };
	globalThis.__linkProvider = sent;
	globalThis.__linkProviderName = provider;
	globalThis.__linkCookies = {};
	t.after(() => { for (const key of ['__linkProviderFailures', '__linkSendFailures', '__linkOnSendFailure', '__linkBeforeSend', '__mailflareNodeEnv', '__linkUser', '__linkProvider', '__linkProviderName', '__linkCookies']) delete globalThis[key]; });
	const row = (sql, ...args) => DB.db.prepare(sql).get(...args);
	let requests = 0;
	const draft = async () => {
		const created = await app.createDraft(post('/api/drafts', { ...fields, requestId: `c0ffee00-0000-4000-8000-${String(++requests).padStart(12, '0')}` }));
		assert.equal(created.status, 200, JSON.stringify(await created.clone().json()));
		return (await created.json()).draft.id;
	};
	// A stored file on the draft. `declared` is the size the row records; the object holds `bytes`.
	const addFile = async (draftId, { id, filename, declared, bytes = 16, linkedRead = false }) => {
		const r2Key = `attachments/${draftId}/${id}/${filename}`;
		objects.set(r2Key, new Uint8Array(bytes).fill(7).buffer);
		if (linkedRead) unreadable.add(r2Key);
		DB.db.prepare(`INSERT INTO message_attachments(id,message_id,filename,content_type,size,disposition,r2_key,created_at) VALUES(?,?,?,?,?,'attachment',?,1)`)
			.run(id, draftId, filename, 'application/octet-stream', declared ?? bytes, r2Key);
		return r2Key;
	};
	return { DB, env, objects, sent, queued, row, draft, addFile, unreadable, aborted };
}

const fields = { mailboxId: 'box', from: 'owner@example.test', to: 'maya@partner.test', cc: '', bcc: '', subject: 'Unterlagen', html: '<p>Anbei.</p>', text: 'Anbei.' };
const post = (path, body) => new Request(`https://mailflare.test${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Mailflare-Session': 'dev_synthetic' }, body: JSON.stringify(body) });
const send = (draftId, extra = {}) => app.sendRoute(post('/api/send', { ...fields, to: ['maya@partner.test'], cc: undefined, bcc: undefined, draftId, ...extra }));
const ok = async response => { assert.equal(response.status, 200, JSON.stringify(await response.clone().json())); return response.json(); };
const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 60_000, `${label}: ${new Date(actual).toISOString()} vs ${new Date(expected).toISOString()}`);
const reopen = async draftId => (await ok(await app.getDraft(new Request(`https://mailflare.test/api/drafts/${draftId}`), { params: Promise.resolve({ id: draftId }) }))).draft;

test('a 60 MB draft file is linked and never read', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	const { messageId } = await ok(await send(draftId));
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].attachments.length, 0, 'the provider gets no attachment');
	assert.match(f.sent[0].html, /https:\/\/files\.example\.test\/d\/[A-Za-z0-9_-]{43}/);
	assert.match(f.sent[0].text, /https:\/\/files\.example\.test\/d\/[A-Za-z0-9_-]{43}/);
	assert.match(f.sent[0].html, /Video\.mp4/);
	assert.match(f.sent[0].text, /Video\.mp4 \(60\.0 MB\)/);
	const links = f.DB.db.prepare('SELECT * FROM shared_links').all();
	assert.equal(links.length, 1);
	assert.equal(links[0].message_id, messageId);
	near(links[0].expires_at * 1000, Date.now() + 30 * DAY, 'default expiry');
	assert.deepEqual({ ...f.row('SELECT message_id, delivery FROM message_attachments WHERE id=?', 'att_big') }, { message_id: messageId, delivery: 'link' });
	assert.equal(f.row('SELECT count(*) n FROM shared_link_files WHERE attachment_id=?', 'att_big').n, 1);
	// The sent view shows the block too.
	assert.match(f.row('SELECT html_body FROM messages WHERE id=?', messageId).html_body, /files\.example\.test\/d\//);
});

test('linkExpiryDays 7 gives an expiry 7 days after delivery', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	await ok(await send(draftId, { linkExpiryDays: 7 }));
	near(f.row('SELECT expires_at FROM shared_links').expires_at * 1000, Date.now() + 7 * DAY, 'chosen expiry');
});

test('cloudflare: a 4 MB in-memory file next to a linked one joins the same link', async t => {
	const f = await fixture(t, { provider: 'cloudflare' });
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	await f.addFile(draftId, { id: 'att_mid', filename: 'Scan.pdf', bytes: 4_000_000 });
	await f.addFile(draftId, { id: 'att_small', filename: 'Note.txt', bytes: 1_000 });
	const { messageId } = await ok(await send(draftId));
	assert.deepEqual(f.sent[0].attachments.map(file => file.filename), ['Note.txt'], 'only the small file stays attached');
	assert.equal(f.DB.db.prepare('SELECT count(*) n FROM shared_links').get().n, 1, 'one link for both');
	const linked = f.DB.db.prepare(`SELECT a.filename FROM shared_link_files l JOIN message_attachments a ON a.id=l.attachment_id ORDER BY a.filename`).all().map(r => r.filename);
	assert.deepEqual(linked, ['Scan.pdf', 'Video.mp4']);
	assert.equal(f.row(`SELECT delivery FROM message_attachments WHERE message_id=? AND filename='Scan.pdf'`, messageId).delivery, 'link');
	assert.match(f.sent[0].text, /Scan\.pdf/);
	assert.match(f.sent[0].text, /Video\.mp4/);
	const size = new TextEncoder().encode(f.sent[0].html + f.sent[0].text).byteLength + f.sent[0].attachments.reduce((n, a) => n + a.content.byteLength, 0);
	assert.ok(size < 5 * 1024 * 1024, 'the message stays under 5 MiB');
});

test('resend: a 4 MB file stays attached', async t => {
	const f = await fixture(t, { provider: 'resend' });
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_mid', filename: 'Scan.pdf', bytes: 4_000_000 });
	await ok(await send(draftId));
	assert.deepEqual(f.sent[0].attachments.map(file => [file.filename, file.content.byteLength]), [['Scan.pdf', 4_000_000]]);
	assert.equal(f.DB.db.prepare('SELECT count(*) n FROM shared_links').get().n, 0);
	assert.equal(f.sent[0].html, '<p>Anbei.</p>', 'the body is unchanged when nothing is linked');
});

test('undoSeconds 10 then cancel-schedule creates no shared_links row', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	const result = await ok(await send(draftId, { undoSeconds: 10 }));
	assert.ok(result.undoUntil);
	assert.equal(f.sent.length, 0);
	const cancelled = await app.cancelSchedule(new Request(`https://mailflare.test/api/messages/${result.messageId}/cancel-schedule`, { method: 'POST' }), { params: Promise.resolve({ messageId: result.messageId }) });
	assert.equal(cancelled.status, 200, JSON.stringify(await cancelled.clone().json()));
	assert.equal(f.DB.db.prepare('SELECT count(*) n FROM shared_links').get().n, 0);
	assert.equal(f.row('SELECT status FROM messages WHERE id=?', result.messageId).status, 'draft');
	assert.equal(f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big').message_id, result.messageId, 'the moved file is on the restored draft');
	assert.equal(f.sent.length, 0);
});

test('cancelling an undo window gives the restored draft its moved file back as attached, so the next send decides afresh', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	const result = await ok(await send(draftId, { undoSeconds: 10 }));
	assert.equal(f.row('SELECT delivery FROM message_attachments WHERE id=?', 'att_big').delivery, 'link', 'the waiting message links it');
	const cancel = () => app.cancelSchedule(new Request(`https://mailflare.test/api/messages/${result.messageId}/cancel-schedule`, { method: 'POST' }), { params: Promise.resolve({ messageId: result.messageId }) });
	assert.equal((await cancel()).status, 200);
	assert.deepEqual({ ...f.row('SELECT message_id, delivery FROM message_attachments WHERE id=?', 'att_big') }, { message_id: result.messageId, delivery: 'attached' });
	// A message that is no longer waiting is left alone.
	f.DB.db.prepare(`UPDATE message_attachments SET delivery='link' WHERE id='att_big'`).run();
	await cancel();
	assert.equal(f.row('SELECT delivery FROM message_attachments WHERE id=?', 'att_big').delivery, 'link', 'nothing changes without a waiting send');
});

test('queue delivery after undo window links without loading the linked row', async t => {
	const f = await fixture(t, { provider: 'cloudflare' });
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	await f.addFile(draftId, { id: 'att_small', filename: 'Note.txt', bytes: 1_000 });
	const result = await ok(await send(draftId, { undoSeconds: 10, linkExpiryDays: 90 }));
	assert.equal(f.queued.length, 1);
	assert.equal(f.DB.db.prepare('SELECT count(*) n FROM shared_links').get().n, 0, 'no link while the message waits');
	f.DB.db.prepare('UPDATE outbound_jobs SET scheduled_at=? WHERE message_id=?').run(Math.floor(Date.now() / 1000) - 1, result.messageId);
	await app.processOutboundQueue(f.env, f.queued[0].body);
	assert.equal(f.sent.length, 1);
	assert.deepEqual(f.sent[0].attachments.map(file => file.filename), ['Note.txt']);
	assert.match(f.sent[0].text, /files\.example\.test\/d\//);
	assert.equal(f.row('SELECT status FROM messages WHERE id=?', result.messageId).status, 'sent');
	near(f.row('SELECT expires_at FROM shared_links WHERE message_id=?', result.messageId).expires_at * 1000, Date.now() + 90 * DAY, 'expiry kept through the queue');
});

test('no FILES_ORIGIN with a 60 MB draft file is 409 LINKS_UNAVAILABLE and nothing is sent', async t => {
	const f = await fixture(t, { filesOrigin: null });
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	const response = await send(draftId);
	assert.equal(response.status, 409);
	assert.equal((await response.json()).code, 'LINKS_UNAVAILABLE');
	assert.equal(f.sent.length, 0);
	assert.equal(f.row('SELECT status FROM messages WHERE id=?', draftId).status, 'draft', 'the draft stays');
	assert.equal(f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big').message_id, draftId);
	assert.equal(f.DB.db.prepare("SELECT count(*) n FROM messages WHERE status<>'draft'").get().n, 0);
});

// A pending upload last touched `minutes` ago: a part PUT or a resumed start bumps updated_at.
const pendingUpload = (f, draftId, minutes) => {
	const touched = Math.floor(Date.now() / 1000) - minutes * 60;
	f.DB.db.prepare(`INSERT INTO attachment_uploads(id,message_id,filename,content_type,size,r2_key,upload_id,part_size,fingerprint,created_at,updated_at) VALUES('up',?,'Video.mp4','video/mp4',60000000,?,'mp',67108864,'fp',?,?)`)
		.run(draftId, `attachments/${draftId}/up/Video.mp4`, touched, touched);
};

test('an upload touched within ten minutes is 409 UPLOAD_PENDING and nothing is sent', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	pendingUpload(f, draftId, 5);
	const response = await send(draftId);
	assert.equal(response.status, 409);
	assert.deepEqual(await response.json(), { code: 'UPLOAD_PENDING', error: 'A file is still uploading' });
	assert.equal(f.sent.length, 0);
	assert.equal(f.row('SELECT count(*) n FROM attachment_uploads').n, 1, 'the upload stays');
	assert.deepEqual(f.aborted, []);
});

test('an upload nobody touched for over ten minutes (a reload or closed tab) is discarded and the send goes', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	pendingUpload(f, draftId, 11);
	await ok(await send(draftId));
	assert.equal(f.sent.length, 1);
	assert.doesNotMatch(f.sent[0].text, /Video\.mp4/, 'the unfinished file is not sent');
	assert.equal(f.row('SELECT count(*) n FROM attachment_uploads').n, 0, 'the upload row is gone');
	assert.deepEqual(f.aborted, [{ key: `attachments/${draftId}/up/Video.mp4`, uploadId: 'mp' }], 'its parts are discarded in storage');
});

test('an abandoned upload renewed at the last moment before the send acts on it is not aborted, and the send is 409', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	pendingUpload(f, draftId, 11);
	// A part PUT lands right before the server first removes or aborts anything of the upload.
	let renewed = false;
	const renew = () => {
		if (renewed) return;
		renewed = true;
		f.DB.db.prepare('UPDATE attachment_uploads SET updated_at=? WHERE id=?').run(Math.floor(Date.now() / 1000), 'up');
	};
	const DB = f.env.DB;
	const wrap = (statement, sql) => new Proxy(statement, { get(target, name) {
		const value = target[name];
		if (name === 'bind') return (...args) => wrap(value.apply(target, args), sql);
		if (['first', 'run', 'all', 'raw'].includes(name)) return async (...args) => {
			if (/^\s*(delete|update)\b[\s\S]*attachment_uploads/i.test(sql)) renew();
			return value.apply(target, args);
		};
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	f.env.DB = new Proxy(DB, { get(target, name) {
		if (name === 'prepare') return sql => wrap(target.prepare(sql), sql);
		const value = target[name];
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	const resume = f.env.BUCKET.resumeMultipartUpload;
	f.env.BUCKET.resumeMultipartUpload = (key, uploadId) => { const upload = resume(key, uploadId); return { abort: async () => { renew(); return upload.abort(); } }; };
	const response = await send(draftId);
	assert.ok(renewed, 'the upload was renewed during the send');
	assert.equal(response.status, 409, JSON.stringify(await response.clone().json()));
	assert.equal((await response.json()).code, 'UPLOAD_PENDING');
	assert.deepEqual(f.aborted, [], 'the renewed upload keeps its parts');
	assert.equal(f.row('SELECT count(*) n FROM attachment_uploads').n, 1, 'and its row');
	assert.equal(f.sent.length, 0);
});

test('the body block is German when the request locale is de', async t => {
	const f = await fixture(t);
	globalThis.__linkCookies = { 'mailflare-locale': 'de' };
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video <1>.mp4', declared: 60_000_000, linkedRead: true });
	await ok(await send(draftId));
	assert.match(f.sent[0].text, /Video <1>\.mp4 \(60,0 MB\)/);
	assert.match(f.sent[0].text, /herunterladen/i);
	const year = new Date(Date.now() + 30 * DAY).getUTCFullYear();
	const month = new Intl.DateTimeFormat('de-DE', { month: 'long', timeZone: 'UTC' }).format(new Date(Date.now() + 30 * DAY));
	assert.match(f.sent[0].text, new RegExp(`${month} ${year}`));
	assert.match(f.sent[0].html, /Video &lt;1&gt;\.mp4/, 'names are escaped in HTML');
	assert.doesNotMatch(f.sent[0].html, /Video <1>/);
});

test('the draft is gone after send and the linked object still exists', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	const key = await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	const { messageId } = await ok(await send(draftId));
	assert.equal(f.row('SELECT count(*) n FROM messages WHERE id=?', draftId).n, 0, 'the draft is gone');
	assert.ok(f.objects.has(key), 'the linked object survives the draft removal');
	assert.equal(f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big').message_id, messageId);
	assert.equal(f.row('SELECT count(*) n FROM message_linked_files').n, 0, 'the draft\'s reference went with it, and the message owns, not references, its file');
});

test('a send that fails before the provider gives the linked file back to the draft, and the next send carries it', async t => {
	const f = await fixture(t, { provider: 'cloudflare' });
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	globalThis.__linkProviderFailures = 1;
	const failed = await send(draftId);
	assert.equal(failed.status, 500, JSON.stringify(await failed.clone().json()));
	assert.equal(f.sent.length, 0);
	assert.deepEqual({ ...f.row('SELECT message_id, delivery FROM message_attachments WHERE id=?', 'att_big') }, { message_id: draftId, delivery: 'attached' }, 'the draft holds the file again');
	assert.equal(f.row("SELECT count(*) n FROM messages WHERE status='failed'").n, 1);
	assert.equal(f.DB.db.prepare('SELECT count(*) n FROM shared_links').get().n, 0);
	assert.equal(f.row('SELECT count(*) n FROM message_linked_files').n, 0, 'the draft owns the file again and does not also reference it');
	assert.deepEqual((await reopen(draftId)).attachments.map(file => [file.id, !!file.linked]), [['att_big', false]], 'the draft lists the file once, as its own');
	const { messageId } = await ok(await send(draftId));
	assert.equal(f.sent.length, 1);
	assert.match(f.sent[0].text, /Video\.mp4 \(60\.0 MB\)/);
	assert.match(f.sent[0].text, /files\.example\.test\/d\//);
	assert.equal(f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big').message_id, messageId);
});

test('a second send of a draft whose linked file another send already took is refused and delivers nothing', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	const first = await ok(await send(draftId));
	// The losing request loaded the draft before the winner moved the file, then publishes.
	await assert.rejects(app.sendEmail(f.env, { userId: 'owner', mailboxId: 'box', from: 'owner@example.test', to: 'maya@partner.test', subject: 'Unterlagen', text: 'Anbei.',
		sourceDraftId: draftId, linkedAttachmentIds: ['att_big'] }), /already sent/);
	assert.equal(f.sent.length, 1, 'only the first send went out');
	const loser = f.row("SELECT m.status, j.status job, j.error FROM messages m JOIN outbound_jobs j ON j.message_id=m.id WHERE m.id<>?", first.messageId);
	assert.deepEqual({ ...loser }, { status: 'failed', job: 'failed', error: 'draft_already_sent' });
	assert.equal(f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big').message_id, first.messageId, 'the file stays with the sent message');
});

test('files carried by the request use up the in-memory budget, so a draft file that would fit alone goes as a link', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_mid', filename: 'Scan.pdf', bytes: 10_000_000, linkedRead: true });
	// 16 MB in the request plus the draft's 10 MB passes 25 MB; either alone would fit.
	const carried = ['Report-1.pdf', 'Report-2.pdf'].map(filename => ({ filename, type: 'application/pdf', contentBase64: Buffer.alloc(8_000_000, 1).toString('base64') }));
	const { messageId } = await ok(await send(draftId, { attachments: carried }));
	assert.deepEqual(f.sent[0].attachments.map(file => file.filename), ['Report-1.pdf', 'Report-2.pdf']);
	assert.deepEqual({ ...f.row('SELECT message_id, delivery FROM message_attachments WHERE id=?', 'att_mid') }, { message_id: messageId, delivery: 'link' });
	assert.match(f.sent[0].text, /Scan\.pdf \(10\.0 MB\)/);
});

test('ten files carried by the request leave no attachment slot, so a draft file that fits the budget goes as a link', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_mid', filename: 'Scan.pdf', bytes: 9_000_000, linkedRead: true });
	const carried = Array.from({ length: 10 }, (_, index) => ({ filename: `Beleg-${index + 1}.pdf`, type: 'application/pdf', contentBase64: Buffer.alloc(1_000, 1).toString('base64') }));
	const { messageId } = await ok(await send(draftId, { attachments: carried }));
	assert.equal(f.sent[0].attachments.length, 10, 'the provider gets the ten carried files');
	assert.ok(f.sent[0].attachments.every(file => file.filename.startsWith('Beleg-')));
	assert.deepEqual({ ...f.row('SELECT message_id, delivery FROM message_attachments WHERE id=?', 'att_mid') }, { message_id: messageId, delivery: 'link' });
	assert.match(f.sent[0].text, /Scan\.pdf \(9\.0 MB\)/);
});

test('of more draft files than attachment slots, the ones beyond the count go as a link', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	for (let index = 0; index < 12; index += 1) await f.addFile(draftId, { id: `att_${index}`, filename: `Foto-${index}.jpg`, bytes: 1_000 + index });
	const { messageId } = await ok(await send(draftId));
	assert.equal(f.sent[0].attachments.length, 10);
	assert.equal(f.row(`SELECT count(*) n FROM message_attachments WHERE message_id=? AND delivery='link'`, messageId).n, 2);
	assert.equal((f.sent[0].text.match(/Foto-\d+\.jpg \(/g) ?? []).length, 2, 'the block names the two linked files');
});

// Forwarding: a linked file of the source is referenced (message_linked_files), never copied.
const forward = async sourceId => {
	const created = await app.createDraft(post('/api/drafts', { ...fields, subject: 'Fwd: Unterlagen', forwardOfMessageId: sourceId }));
	return ok(created);
};
const filesGet = (env, path) => app.handleFilesHostRequest(new Request(`${FILES_ORIGIN}${path}`), env, { waitUntil: () => {} });
const linkToken = (f, messageId) => f.row('SELECT token FROM shared_links WHERE message_id=?', messageId).token;
// A sent message with a 60 MB linked file and a small attached one, sent the real way.
async function sentOriginal(f) {
	const draftId = await f.draft();
	const bigKey = await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, bytes: 32, linkedRead: true });
	await f.addFile(draftId, { id: 'att_small', filename: 'Note.txt', bytes: 1_000 });
	const { messageId } = await ok(await send(draftId));
	f.sent.length = 0;
	return { messageId, bigKey };
}

test('forwarding a message with a linked file copies no bytes and the forward\'s link serves the original object', async t => {
	const f = await fixture(t);
	const original = await sentOriginal(f);
	const objectsBefore = f.objects.size;
	const { draft } = await forward(original.messageId);
	const linked = draft.attachments.filter(file => file.linked);
	assert.deepEqual(linked.map(file => ({ id: file.id, filename: file.filename, size: file.size, linked: file.linked, sourceMessageId: file.sourceMessageId })),
		[{ id: 'att_big', filename: 'Video.mp4', size: 60_000_000, linked: true, sourceMessageId: original.messageId }]);
	assert.deepEqual(draft.attachments.filter(file => !file.linked).map(file => file.filename), ['Note.txt'], 'the small file is copied as before');
	assert.notEqual(draft.attachments.find(file => file.filename === 'Note.txt').id, 'att_small');
	assert.equal(f.objects.size, objectsBefore + 1, 'only the small file was copied in storage');
	assert.equal(f.row('SELECT count(*) n FROM message_attachments WHERE filename=?', 'Video.mp4').n, 1, 'no second row for the linked file');
	assert.equal(f.row('SELECT count(*) n FROM message_linked_files WHERE message_id=? AND attachment_id=?', draft.id, 'att_big').n, 1);
	// The draft as the composer reopens it lists the reference too.
	const reopened = await ok(await app.getDraft(new Request(`https://mailflare.test/api/drafts/${draft.id}`), { params: Promise.resolve({ id: draft.id }) }));
	assert.deepEqual(reopened.draft.attachments.filter(file => file.linked).map(file => [file.id, file.sourceMessageId]), [['att_big', original.messageId]]);
	const { messageId } = await ok(await send(draft.id));
	assert.equal(f.sent.length, 1);
	assert.deepEqual(f.sent[0].attachments.map(file => file.filename), ['Note.txt']);
	assert.match(f.sent[0].text, /Video\.mp4 \(60\.0 MB\)/);
	const token = linkToken(f, messageId);
	assert.notEqual(token, linkToken(f, original.messageId), 'the forward has its own link');
	assert.match(f.sent[0].text, new RegExp(`/d/${token}`));
	assert.equal(f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big').message_id, original.messageId, 'the file stays with the original');
	assert.equal(f.row('SELECT count(*) n FROM message_linked_files WHERE message_id=? AND attachment_id=?', messageId, 'att_big').n, 1, 'the reference moved to the sent forward');
	f.unreadable.delete(original.bigKey); // the download streams the object
	const page = await filesGet(f.env, `/d/${token}`);
	assert.equal(page.status, 200);
	assert.match(await page.text(), /Video\.mp4/);
	const file = await filesGet(f.env, `/d/${token}/att_big`);
	assert.equal(file.status, 200);
	assert.deepEqual(new Uint8Array(await file.arrayBuffer()), new Uint8Array(32).fill(7), 'the original object is served');
});

test('trashing the original makes the forward\'s link 404', async t => {
	const f = await fixture(t);
	const original = await sentOriginal(f);
	const { draft } = await forward(original.messageId);
	const { messageId } = await ok(await send(draft.id));
	const token = linkToken(f, messageId);
	f.unreadable.delete(original.bigKey);
	assert.equal((await filesGet(f.env, `/d/${token}/att_big`)).status, 200);
	f.DB.db.prepare("UPDATE messages SET status='trash' WHERE id=?").run(original.messageId);
	assert.equal((await filesGet(f.env, `/d/${token}`)).status, 404);
	assert.equal((await filesGet(f.env, `/d/${token}/att_big`)).status, 404);
	f.DB.db.prepare("UPDATE messages SET status='sent' WHERE id=?").run(original.messageId);
	assert.equal((await filesGet(f.env, `/d/${token}/att_big`)).status, 200, 'restoring the original serves the file again');
});

test('deleting the original removes the forward\'s reference row', async t => {
	const f = await fixture(t);
	const original = await sentOriginal(f);
	const { draft } = await forward(original.messageId);
	const { messageId } = await ok(await send(draft.id));
	const { draft: pending } = await forward(original.messageId);
	assert.equal(f.row('SELECT count(*) n FROM message_linked_files WHERE attachment_id=?', 'att_big').n, 2);
	await app.deleteMessageWithObjects(f.env, app.getDb(f.env), original.messageId, null);
	assert.equal(f.row('SELECT count(*) n FROM message_linked_files').n, 0, 'both references went by cascade');
	assert.ok(!f.objects.has(original.bigKey));
	assert.equal((await filesGet(f.env, `/d/${linkToken(f, messageId)}`)).status, 404);
	const reopened = await ok(await app.getDraft(new Request(`https://mailflare.test/api/drafts/${pending.id}`), { params: Promise.resolve({ id: pending.id }) }));
	assert.deepEqual(reopened.draft.attachments.filter(file => file.linked), []);
});

test('forwarding a forward carries its references over without copying', async t => {
	const f = await fixture(t);
	const original = await sentOriginal(f);
	const { draft } = await forward(original.messageId);
	const { messageId } = await ok(await send(draft.id));
	const objectsBefore = f.objects.size;
	const { draft: second } = await forward(messageId);
	assert.deepEqual(second.attachments.filter(file => file.linked).map(file => [file.id, file.sourceMessageId]), [['att_big', original.messageId]]);
	assert.equal(f.objects.size, objectsBefore + 1, 'only Note.txt is copied again');
	assert.equal(f.row('SELECT count(*) n FROM message_linked_files WHERE message_id=? AND attachment_id=?', second.id, 'att_big').n, 1);
});

test('a referenced file in the trash is not linked again: the forward sends without it, also with links off', async t => {
	const f = await fixture(t);
	const original = await sentOriginal(f);
	const { draft } = await forward(original.messageId);
	f.DB.db.prepare('UPDATE message_attachments SET trashed_at=1 WHERE id=?').run('att_big');
	assert.deepEqual(await app.listLinkedReferenceIds(f.env, draft.id), []);
	f.env.FILES_ORIGIN = null;
	const { messageId } = await ok(await send(draft.id));
	assert.deepEqual(f.sent[0].attachments.map(file => file.filename), ['Note.txt']);
	assert.doesNotMatch(f.sent[0].text, /Video\.mp4/);
	assert.equal(f.row('SELECT count(*) n FROM shared_links WHERE message_id=?', messageId).n, 0);
});

test('forwarding the user\'s own draft references a file over the attachment cap instead of reading it', async t => {
	const f = await fixture(t);
	const sourceId = await f.draft();
	const bigKey = await f.addFile(sourceId, { id: 'att_upload', filename: 'Rohschnitt.mov', declared: 60_000_000, linkedRead: true });
	await f.addFile(sourceId, { id: 'att_note', filename: 'Note.txt', bytes: 1_000 });
	const objectsBefore = f.objects.size;
	const { draft } = await forward(sourceId);
	assert.deepEqual(draft.attachments.filter(file => file.linked).map(file => [file.id, file.sourceMessageId]), [['att_upload', sourceId]], 'referenced, never copied');
	assert.deepEqual(draft.attachments.filter(file => !file.linked).map(file => file.filename), ['Note.txt']);
	assert.equal(f.objects.size, objectsBefore + 1, 'only the small file was copied');
	assert.ok(f.objects.has(bigKey));
	assert.equal(f.row('SELECT count(*) n FROM message_linked_files WHERE message_id=? AND attachment_id=?', draft.id, 'att_upload').n, 1);
});

test('removing a reference from a forward draft leaves the original untouched', async t => {
	const f = await fixture(t);
	const original = await sentOriginal(f);
	const { draft } = await forward(original.messageId);
	const remove = id => app.deleteDraftAttachment(new Request(`https://mailflare.test/api/drafts/${draft.id}/attachments/${id}`, { method: 'DELETE' }), { params: Promise.resolve({ id: draft.id, attachmentId: id }) });
	assert.equal((await remove('att_big')).status, 200);
	assert.equal(f.row('SELECT count(*) n FROM message_linked_files WHERE message_id=?', draft.id).n, 0);
	assert.equal(f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big').message_id, original.messageId, 'the original row survives');
	assert.ok(f.objects.has(original.bigKey), 'the original object survives');
	assert.equal((await remove('att_big')).status, 404, 'a reference that is gone is not found');
	// Deleting the draft never touches the referenced file either.
	const { draft: other } = await forward(original.messageId);
	await app.deleteMessageWithObjects(f.env, app.getDb(f.env), other.id, null);
	assert.ok(f.objects.has(original.bigKey));
	assert.equal(f.row('SELECT count(*) n FROM message_attachments WHERE id=?', 'att_big').n, 1);
});

// The provider call began and broke off: the mail may be out, with its link, so that message keeps the files.

test('a send whose outcome is unknown leaves the draft referencing its linked file, and sending it again carries the link', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	const key = await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, bytes: 32, linkedRead: true });
	globalThis.__linkSendFailures = 1;
	const failed = await send(draftId);
	assert.equal(failed.status, 500, JSON.stringify(await failed.clone().json()));
	assert.equal((await failed.json()).code, 'delivery_unknown');
	const unknown = f.row("SELECT m.id FROM messages m JOIN outbound_jobs j ON j.message_id=m.id WHERE j.status='unknown'").id;
	assert.equal(f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big').message_id, unknown, 'the message that may be out keeps the file');
	const draft = await reopen(draftId);
	assert.deepEqual(draft.attachments.map(file => [file.id, file.filename, file.linked, file.sourceMessageId]), [['att_big', 'Video.mp4', true, unknown]], 'the draft lists the file as a linked reference');
	const { messageId } = await ok(await send(draftId));
	assert.equal(f.sent.length, 1);
	const token = linkToken(f, messageId);
	assert.match(f.sent[0].text, /Video\.mp4 \(60\.0 MB\)/);
	assert.match(f.sent[0].html, /Video\.mp4/);
	assert.match(f.sent[0].text, new RegExp(`https://files\\.example\\.test/d/${token}`));
	assert.match(f.sent[0].html, new RegExp(`https://files\\.example\\.test/d/${token}`));
	assert.equal(f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big').message_id, messageId, 'the send that is certainly out takes the file over');
	assert.equal(f.row('SELECT count(*) n FROM message_linked_files WHERE message_id=? AND attachment_id=?', unknown, 'att_big').n, 1, 'the first message references it');
	f.unreadable.delete(key);
	const file = await filesGet(f.env, `/d/${token}/att_big`);
	assert.equal(file.status, 200, 'the resend\'s link serves the same object');
	assert.deepEqual(new Uint8Array(await file.arrayBuffer()), new Uint8Array(32).fill(7));
});

test('a forward whose send outcome is unknown keeps its references on the draft', async t => {
	const f = await fixture(t);
	const original = await sentOriginal(f);
	const { draft } = await forward(original.messageId);
	globalThis.__linkSendFailures = 1;
	const failed = await send(draft.id);
	assert.equal(failed.status, 500, JSON.stringify(await failed.clone().json()));
	const unknown = f.row("SELECT m.id FROM messages m JOIN outbound_jobs j ON j.message_id=m.id WHERE j.status='unknown'").id;
	assert.equal(f.row('SELECT count(*) n FROM message_linked_files WHERE message_id=? AND attachment_id=?', unknown, 'att_big').n, 1, 'the message that may be out keeps its reference');
	assert.deepEqual((await reopen(draft.id)).attachments.filter(file => file.linked).map(file => [file.id, file.sourceMessageId]), [['att_big', original.messageId]]);
	const { messageId } = await ok(await send(draft.id));
	assert.match(f.sent[0].text, new RegExp(`/d/${linkToken(f, messageId)}`));
	assert.match(f.sent[0].text, /Video\.mp4 \(60\.0 MB\)/);
});

// Every write fails from the moment the provider call breaks off (a D1 outage at the worst time); reads still work.
function failWritesAfterProviderFailure(f) {
	const state = { down: false };
	globalThis.__linkOnSendFailure = () => { state.down = true; };
	const writes = /^\s*(insert|update|delete|replace)\b/i;
	const refuse = sql => { if (state.down && writes.test(sql)) throw new Error('Synthetic D1 outage'); };
	const DB = f.env.DB;
	const wrap = (statement, sql) => new Proxy(statement, { get(target, name) {
		const value = target[name];
		if (name === 'bind') return (...args) => wrap(value.apply(target, args), sql);
		if (['first', 'run', 'all', 'raw'].includes(name)) return async (...args) => { refuse(sql); return value.apply(target, args); };
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	f.env.DB = new Proxy(DB, { get(target, name) {
		if (name === 'prepare') return sql => wrap(target.prepare(sql), sql);
		if (name === 'batch') return async statements => { if (state.down) throw new Error('Synthetic D1 outage'); return target.batch(statements); };
		const value = target[name];
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	return state;
}

test('when every write after a broken-off provider call fails, the draft is refused until that send counts as unknown, then links its file', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	const key = await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, bytes: 32, linkedRead: true });
	const outage = failWritesAfterProviderFailure(f);
	globalThis.__linkSendFailures = 1;
	const failed = await send(draftId);
	assert.equal(failed.status, 500, JSON.stringify(await failed.clone().json()));
	assert.ok(outage.down, 'the outage began with the provider failure');
	outage.down = false;
	const first = f.row("SELECT id FROM messages WHERE id<>? AND direction='outbound'", draftId).id;
	assert.equal(f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big').message_id, first, 'the message that may be out keeps the file');
	assert.deepEqual((await reopen(draftId)).attachments.map(file => [file.id, file.linked, file.sourceMessageId]), [['att_big', true, first]], 'the draft references it without any write after the provider call');
	// As far as the database knows, that send is still under way: sending the draft again could deliver it twice.
	const refused = await send(draftId);
	assert.equal(refused.status, 409, JSON.stringify(await refused.clone().json()));
	assert.equal((await refused.json()).error, 'This draft was already sent');
	assert.equal(f.sent.length, 0, 'nothing went out');
	// Once a send has been "sending" for longer than an uncertain one may, it counts as unknown and the draft links the file.
	f.DB.db.prepare('UPDATE outbound_jobs SET updated_at=? WHERE message_id=?').run(Math.floor(Date.now() / 1000) - 16 * 60, first);
	const { messageId } = await ok(await send(draftId));
	const token = linkToken(f, messageId);
	assert.match(f.sent[0].text, /Video\.mp4 \(60\.0 MB\)/);
	assert.match(f.sent[0].text, new RegExp(`/d/${token}`));
	f.unreadable.delete(key);
	assert.equal((await filesGet(f.env, `/d/${token}/att_big`)).status, 200, 'the resend\'s link serves the file');
});

test('a forward that fails before the provider keeps exactly its one reference, and the failed message keeps none', async t => {
	const f = await fixture(t, { provider: 'cloudflare' });
	const original = await sentOriginal(f);
	const { draft } = await forward(original.messageId);
	globalThis.__linkProviderFailures = 1;
	const failed = await send(draft.id);
	assert.equal(failed.status, 500, JSON.stringify(await failed.clone().json()));
	const refused = f.row("SELECT id FROM messages WHERE status='failed'").id;
	assert.equal(f.row('SELECT count(*) n FROM message_linked_files WHERE message_id=?', refused).n, 0, 'the failed message gives its copy back');
	assert.deepEqual(f.DB.db.prepare('SELECT attachment_id FROM message_linked_files WHERE message_id=?').all(draft.id).map(row => row.attachment_id), ['att_big']);
	assert.equal(f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big').message_id, original.messageId, 'the original keeps its file');
	const { messageId } = await ok(await send(draft.id));
	assert.match(f.sent[0].text, new RegExp(`/d/${linkToken(f, messageId)}`));
});

test('deleting the draft after a send whose outcome is unknown never removes the file that message took', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	const key = await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, bytes: 32, linkedRead: true });
	globalThis.__linkSendFailures = 1;
	assert.equal((await send(draftId)).status, 500);
	const unknown = f.row("SELECT m.id FROM messages m JOIN outbound_jobs j ON j.message_id=m.id WHERE j.status='unknown'").id;
	await app.deleteMessageWithObjects(f.env, app.getDb(f.env), draftId, null);
	assert.equal(f.row('SELECT count(*) n FROM messages WHERE id=?', draftId).n, 0, 'the draft is gone');
	assert.equal(f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big').message_id, unknown, 'its reference was not an owned row');
	assert.ok(f.objects.has(key), 'the object stays with the message that may be out');
	assert.equal(f.row('SELECT count(*) n FROM message_linked_files').n, 0);
});

// A send whose outcome is unknown, then the draft sent again: the leftover is the first message, still "queued".
async function unknownThenDraft(f) {
	const draftId = await f.draft();
	const key = await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, bytes: 32, linkedRead: true });
	globalThis.__linkSendFailures = 1;
	assert.equal((await send(draftId)).status, 500);
	const leftover = f.row("SELECT m.id FROM messages m JOIN outbound_jobs j ON j.message_id=m.id WHERE j.status='unknown'").id;
	return { draftId, key, leftover };
}
const owner = (f, id = 'att_big') => f.row('SELECT message_id FROM message_attachments WHERE id=?', id)?.message_id;
const references = (f, messageId) => f.DB.db.prepare('SELECT attachment_id FROM message_linked_files WHERE message_id=? ORDER BY attachment_id').all(messageId).map(row => row.attachment_id);

test('after an unknown outcome and a resend, trashing and deleting the leftover keeps the resend\'s link and object', async t => {
	const f = await fixture(t);
	const { draftId, key, leftover } = await unknownThenDraft(f);
	const { messageId } = await ok(await send(draftId));
	assert.equal(owner(f), messageId, 'the resend owns the file');
	assert.equal(f.row('SELECT delivery FROM message_attachments WHERE id=?', 'att_big').delivery, 'link');
	assert.deepEqual(references(f, leftover), ['att_big'], 'the leftover references it');
	assert.deepEqual(references(f, messageId), [], 'the resend does not also reference its own file');
	const token = linkToken(f, messageId);
	f.unreadable.delete(key);
	f.DB.db.prepare("UPDATE messages SET status='trash' WHERE id=?").run(leftover);
	assert.equal((await filesGet(f.env, `/d/${token}`)).status, 200, 'the page after trashing the leftover');
	assert.equal((await filesGet(f.env, `/d/${token}/att_big`)).status, 200, 'the file after trashing the leftover');
	await app.deleteMessageWithObjects(f.env, app.getDb(f.env), leftover, null);
	assert.ok(f.objects.has(key), 'the object survives deleting the leftover');
	assert.equal((await filesGet(f.env, `/d/${token}`)).status, 200, 'the page after deleting the leftover');
	const file = await filesGet(f.env, `/d/${token}/att_big`);
	assert.equal(file.status, 200, 'the file after deleting the leftover');
	assert.deepEqual(new Uint8Array(await file.arrayBuffer()), new Uint8Array(32).fill(7));
});

test('a resend that fails before the provider takes nothing over: the leftover keeps the file and the draft its one reference', async t => {
	const f = await fixture(t);
	const { draftId, leftover } = await unknownThenDraft(f);
	globalThis.__linkProviderFailures = 1;
	assert.equal((await send(draftId)).status, 500);
	const failed = f.row("SELECT id FROM messages WHERE status='failed'").id;
	assert.equal(owner(f), leftover);
	assert.deepEqual(references(f, draftId), ['att_big']);
	assert.deepEqual(references(f, failed), [], 'the failed resend gives its copy back');
	assert.deepEqual(references(f, leftover), []);
	const { messageId } = await ok(await send(draftId));
	assert.equal(owner(f), messageId, 'the send that is out takes it over');
	assert.deepEqual(references(f, leftover), ['att_big']);
});

test('a resend in its undo window takes nothing over; cancelled and deleted, it leaves the leftover\'s object alone', async t => {
	const f = await fixture(t);
	const { draftId, key, leftover } = await unknownThenDraft(f);
	const waiting = await ok(await send(draftId, { undoSeconds: 10 }));
	assert.equal(owner(f), leftover, 'nothing moves while the resend waits');
	assert.deepEqual(references(f, waiting.messageId), ['att_big']);
	const cancelled = await app.cancelSchedule(new Request(`https://mailflare.test/api/messages/${waiting.messageId}/cancel-schedule`, { method: 'POST' }), { params: Promise.resolve({ messageId: waiting.messageId }) });
	assert.equal(cancelled.status, 200);
	assert.equal(f.row('SELECT status FROM messages WHERE id=?', waiting.messageId).status, 'draft');
	assert.equal(owner(f), leftover);
	assert.deepEqual(references(f, waiting.messageId), ['att_big'], 'the restored draft still references the file');
	await app.deleteMessageWithObjects(f.env, app.getDb(f.env), waiting.messageId, null);
	assert.ok(f.objects.has(key), 'deleting the restored draft keeps the object');
	assert.equal(owner(f), leftover);
});

test('a resend delivered from the queue after its undo window takes the file over', async t => {
	const f = await fixture(t);
	const { draftId, key, leftover } = await unknownThenDraft(f);
	const waiting = await ok(await send(draftId, { undoSeconds: 10 }));
	f.DB.db.prepare('UPDATE outbound_jobs SET scheduled_at=? WHERE message_id=?').run(Math.floor(Date.now() / 1000) - 1, waiting.messageId);
	await app.processOutboundQueue(f.env, f.queued.at(-1).body);
	assert.equal(f.row('SELECT status FROM messages WHERE id=?', waiting.messageId).status, 'sent');
	assert.equal(owner(f), waiting.messageId);
	assert.deepEqual(references(f, leftover), ['att_big']);
	f.unreadable.delete(key);
	f.DB.db.prepare("UPDATE messages SET status='trash' WHERE id=?").run(leftover);
	assert.equal((await filesGet(f.env, `/d/${linkToken(f, waiting.messageId)}/att_big`)).status, 200);
});

test('a sent forward of the sender\'s own draft leaves its large file with the draft, also once the forward is deleted; a received message keeps its file', async t => {
	const f = await fixture(t);
	const sourceId = await f.draft();
	const bigKey = await f.addFile(sourceId, { id: 'att_upload', filename: 'Rohschnitt.mov', declared: 60_000_000, linkedRead: true });
	const { draft } = await forward(sourceId);
	const { messageId } = await ok(await send(draft.id));
	assert.equal(owner(f, 'att_upload'), sourceId, 'the source draft keeps its file');
	assert.deepEqual(references(f, messageId), ['att_upload'], 'the sent forward references it');
	await app.deleteMessageWithObjects(f.env, app.getDb(f.env), messageId, null);
	assert.ok(f.objects.has(bigKey), 'deleting the sent forward keeps the draft\'s object');
	assert.equal(owner(f, 'att_upload'), sourceId);
	assert.deepEqual((await reopen(sourceId)).attachments.map(file => [file.id, !!file.linked]), [['att_upload', false]], 'the draft still lists it as its own');
	const own = await ok(await send(sourceId));
	assert.match(f.sent.at(-1).text, new RegExp(`/d/${linkToken(f, own.messageId)}`), 'and sending the draft links it');
	assert.equal(owner(f, 'att_upload'), own.messageId);
	// A file of a received message is never taken over by a forward of it.
	f.DB.db.prepare(`INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,subject,status,created_at) VALUES('msg_in','owner','box','inbound','maya@partner.test','owner@example.test','Film','received',1)`).run();
	await f.addFile('msg_in', { id: 'att_in', filename: 'Film.mov', declared: 60_000_000, linkedRead: true });
	const { draft: second } = await forward('msg_in');
	const sent = await ok(await send(second.id));
	assert.equal(owner(f, 'att_in'), 'msg_in');
	assert.deepEqual(references(f, sent.messageId), ['att_in']);
});

// Runs `step` once, right after the first statement on message_attachments has run: a concurrent send's batch
// landing between a delete's look at the rows and its removal of their objects.
function interleave(f, step) {
	let armed = true;
	const wrap = (statement, sql) => new Proxy(statement, { get(target, name) {
		const value = target[name];
		if (name === 'bind') return (...args) => wrap(value.apply(target, args), sql);
		if (['first', 'run', 'all', 'raw'].includes(name)) return async (...args) => {
			const result = await value.apply(target, args);
			if (armed && /message_attachments/.test(sql)) { armed = false; step(); }
			return result;
		};
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	const DB = f.env.DB;
	f.env.DB = new Proxy(DB, { get(target, name) {
		if (name === 'prepare') return sql => wrap(target.prepare(sql), sql);
		const value = target[name];
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	return () => !armed;
}
// The message a concurrent send published, and its batch moving the draft's file onto it.
function concurrentSend(f, draftId) {
	f.DB.db.prepare(`INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,subject,status,created_at) VALUES('msg_racing','owner','box','outbound','owner@example.test','maya@partner.test','Unterlagen','queued',1)`).run();
	const result = { moved: 0 };
	result.ran = interleave(f, () => { result.moved = f.DB.db.prepare(`UPDATE message_attachments SET message_id='msg_racing', delivery='link' WHERE id='att_big' AND message_id=?`).run(draftId).changes; });
	return result;
}
const everyRowHasItsObject = f => {
	for (const { id, r2_key } of f.DB.db.prepare('SELECT id, r2_key FROM message_attachments').all()) assert.ok(f.objects.has(r2_key), `${id} lost its object`);
};

test('a draft deleted while a send moves its file away never removes the object of the moved row', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	const key = await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000 });
	await f.addFile(draftId, { id: 'att_small', filename: 'Note.txt', bytes: 1_000 });
	const race = concurrentSend(f, draftId);
	await app.deleteMessageWithObjects(f.env, app.getDb(f.env), draftId, null);
	assert.ok(race.ran(), 'the send\'s batch landed during the delete');
	everyRowHasItsObject(f);
	assert.ok(!race.moved || (f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big')?.message_id === 'msg_racing' && f.objects.has(key)), 'a file the send took keeps its row and object');
	assert.equal(f.row('SELECT count(*) n FROM messages WHERE id=?', draftId).n, 0, 'the draft is gone');
});

test('removing one file while a send moves it away never removes the sent message\'s file', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	const key = await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000 });
	const race = concurrentSend(f, draftId);
	const response = await app.deleteDraftAttachment(new Request(`https://mailflare.test/api/drafts/${draftId}/attachments/att_big`, { method: 'DELETE' }), { params: Promise.resolve({ id: draftId, attachmentId: 'att_big' }) });
	assert.ok([200, 404].includes(response.status), String(response.status));
	assert.ok(race.ran(), 'the send\'s batch landed during the removal');
	everyRowHasItsObject(f);
	assert.ok(!race.moved || (f.row('SELECT message_id FROM message_attachments WHERE id=?', 'att_big')?.message_id === 'msg_racing' && f.objects.has(key)), 'a file the send took keeps its row and object');
});

// Holds the first provider call until `release()`; `reached` resolves once it waits there.
function holdFirstProviderCall() {
	let release, reach;
	const reached = new Promise(resolve => { reach = resolve; });
	const gate = new Promise(resolve => { release = resolve; });
	let first = true;
	globalThis.__linkBeforeSend = async () => { if (!first) return; first = false; reach(); await gate; };
	return { reached, release };
}

test('a draft sent again while its first provider call is under way is refused: exactly one provider call', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	const hold = holdFirstProviderCall();
	const first = send(draftId);
	await hold.reached;
	const second = await send(draftId);
	assert.equal(second.status, 409, JSON.stringify(await second.clone().json()));
	assert.equal((await second.json()).error, 'This draft was already sent');
	hold.release();
	const { messageId } = await ok(await first);
	assert.equal(f.sent.length, 1, 'exactly one provider call');
	assert.equal(owner(f), messageId);
	assert.equal(f.row("SELECT count(*) n FROM messages WHERE direction='outbound' AND status<>'draft'").n, 1, 'the refused send published no message');
});

test('a forward draft sent again while its first provider call is under way is refused: exactly one provider call', async t => {
	const f = await fixture(t);
	const original = await sentOriginal(f);
	const { draft } = await forward(original.messageId);
	const hold = holdFirstProviderCall();
	const first = send(draft.id);
	await hold.reached;
	const second = await send(draft.id);
	assert.equal(second.status, 409, JSON.stringify(await second.clone().json()));
	hold.release();
	await ok(await first);
	assert.equal(f.sent.length, 1, 'exactly one provider call');
	assert.equal(owner(f), original.messageId, 'the original keeps its file');
});

test('a forward of a draft restored by undo leaves the file with that draft, also once the forward is sent and deleted', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	const key = await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	const waiting = await ok(await send(draftId, { undoSeconds: 10 }));
	const cancelled = await app.cancelSchedule(new Request(`https://mailflare.test/api/messages/${waiting.messageId}/cancel-schedule`, { method: 'POST' }), { params: Promise.resolve({ messageId: waiting.messageId }) });
	assert.equal(cancelled.status, 200);
	const restored = waiting.messageId;
	assert.equal(owner(f), restored, 'the restored draft owns the file');
	const { draft } = await forward(restored);
	const { messageId } = await ok(await send(draft.id));
	assert.equal(owner(f), restored, 'the sent forward does not take it');
	await app.deleteMessageWithObjects(f.env, app.getDb(f.env), messageId, null);
	assert.ok(f.objects.has(key), 'deleting the sent forward keeps the object');
	assert.equal(owner(f), restored);
	const sent = await ok(await send(restored));
	assert.match(f.sent.at(-1).text, /Video\.mp4 \(60\.0 MB\)/);
	assert.equal(owner(f), sent.messageId);
});

// Runs `step` once, right after the first statement that deletes rows of message_attachments. Inside a batch it runs
// once the batch has committed: D1 runs a batch as one transaction, so nothing else can land between its statements.
function afterAttachmentClaim(f, step) {
	let armed = true, inBatch = false, due = false;
	const fire = async () => { armed = false; await step(); };
	const wrap = (statement, sql) => new Proxy(statement, { get(target, name) {
		const value = target[name];
		if (name === 'bind') return (...args) => wrap(value.apply(target, args), sql);
		if (['first', 'run', 'all', 'raw'].includes(name)) return async (...args) => {
			const result = await value.apply(target, args);
			if (armed && /^\s*delete\s+from\s+["`]?message_attachments\b/i.test(sql)) { if (inBatch) due = true; else await fire(); }
			return result;
		};
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	const DB = f.env.DB;
	f.env.DB = new Proxy(DB, { get(target, name) {
		if (name === 'prepare') return sql => wrap(target.prepare(sql), sql);
		if (name === 'batch') return async statements => {
			inBatch = true;
			let results;
			try { results = await target.batch(statements); } finally { inBatch = false; }
			if (armed && due) await fire();
			return results;
		};
		const value = target[name];
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	return () => !armed;
}

// After an unknown outcome, the draft gets a small file and is sent again; the user trashes that resend and deletes
// it for good while the provider still holds it, and the provider accepts before or during that delete.
for (const moment of ['before', 'during']) {
	test(`a trashed resend the provider accepts ${moment} its permanent delete leaves no object without its row, and the leftover keeps its file`, async t => {
		const f = await fixture(t);
		const { draftId, key, leftover } = await unknownThenDraft(f);
		await f.addFile(draftId, { id: 'att_small', filename: 'Note.txt', bytes: 1_000 });
		const hold = holdFirstProviderCall();
		const resend = send(draftId);
		await hold.reached;
		const resent = f.row("SELECT m.id FROM messages m JOIN outbound_jobs j ON j.message_id=m.id WHERE j.status='sending'").id;
		f.DB.db.prepare("UPDATE messages SET status='trash' WHERE id=?").run(resent);
		const accept = async () => { hold.release(); await ok(await resend); };
		if (moment === 'before') await accept();
		const accepted = moment === 'during' ? afterAttachmentClaim(f, accept) : () => true;
		await app.deleteMessageWithObjects(f.env, app.getDb(f.env), resent, null);
		assert.ok(accepted(), 'the provider accepted while the delete ran');
		assert.equal(f.sent.length, 1);
		assert.equal(f.row('SELECT count(*) n FROM messages WHERE id=?', resent).n, 0, 'the resend is gone');
		everyRowHasItsObject(f);
		const keys = new Set(f.DB.db.prepare('SELECT r2_key FROM message_attachments').all().map(row => row.r2_key));
		for (const object of f.objects.keys()) assert.ok(keys.has(object), `${object} is left without its row`);
		assert.equal(owner(f), leftover, 'the leftover keeps its file');
		assert.ok(f.objects.has(key), 'and its object');
	});
}

test('a second send whose check ran before the first send published is refused by its own batch and leaves the first send\'s hold alone', async t => {
	const f = await fixture(t);
	const original = await sentOriginal(f);
	const { draft } = await forward(original.messageId);
	const hold = holdFirstProviderCall();
	let first;
	// Right after the second send looked for references held by another send of the draft, the first one publishes.
	let armed = true;
	const DB = f.env.DB;
	const wrap = (statement, sql) => new Proxy(statement, { get(target, name) {
		const value = target[name];
		if (name === 'bind') return (...args) => wrap(value.apply(target, args), sql);
		if (['first', 'run', 'all', 'raw'].includes(name)) return async (...args) => {
			const result = await value.apply(target, args);
			if (armed && /from "message_linked_files" left join "messages"/.test(sql)) { armed = false; first = send(draft.id); await hold.reached; }
			return result;
		};
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	f.env.DB = new Proxy(DB, { get(target, name) {
		if (name === 'prepare') return sql => wrap(target.prepare(sql), sql);
		const value = target[name];
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	const second = await send(draft.id);
	assert.ok(!armed, 'the first send published during the second one');
	assert.equal(second.status, 409, JSON.stringify(await second.clone().json()));
	const holding = f.row("SELECT m.id FROM messages m JOIN outbound_jobs j ON j.message_id=m.id WHERE j.status='sending'").id;
	assert.deepEqual({ ...f.row('SELECT kind, via_message_id FROM message_linked_files WHERE message_id=?', draft.id) }, { kind: 'pending', via_message_id: holding }, 'the draft\'s reference still waits on the first send');
	const refused = f.row("SELECT m.id, j.error FROM messages m JOIN outbound_jobs j ON j.message_id=m.id WHERE m.status='failed'");
	assert.equal(refused.error, 'draft_already_sent');
	assert.deepEqual(references(f, refused.id), [], 'the refused message keeps no reference');
	hold.release();
	await ok(await first);
	assert.equal(f.sent.length, 1, 'exactly one provider call');
});

// R4-1. Send A times out and keeps the file; retry B times out while its status write fails; B is deleted for good;
// C goes out from the draft. Deleting A must not end C's download.
test('a retry deleted after its unrecorded unknown outcome leaves the draft a recovery: deleting the first leftover keeps the sent link', async t => {
	const f = await fixture(t);
	const { draftId, key, leftover: a } = await unknownThenDraft(f);
	const outage = failWritesAfterProviderFailure(f);
	globalThis.__linkSendFailures = 1;
	assert.equal((await send(draftId)).status, 500, 'retry B times out');
	assert.ok(outage.down, 'and its status write fails');
	outage.down = false;
	const b = f.row("SELECT m.id FROM messages m JOIN outbound_jobs j ON j.message_id=m.id WHERE j.status='sending'").id;
	await app.deleteMessageWithObjects(f.env, app.getDb(f.env), b, null);
	const { messageId: c } = await ok(await send(draftId));
	f.unreadable.delete(key);
	const token = linkToken(f, c);
	assert.equal((await filesGet(f.env, `/d/${token}/att_big`)).status, 200, 'C\'s download before A is deleted');
	await app.deleteMessageWithObjects(f.env, app.getDb(f.env), a, null);
	assert.ok(f.objects.has(key), 'the object survives deleting A');
	assert.equal((await filesGet(f.env, `/d/${token}/att_big`)).status, 200, 'C\'s download after A is deleted');
});

// R4-2a. The batch that records the acceptance commits, but its answer is lost, and so is the read that would confirm it.
test('a send whose recorded acceptance could not be confirmed keeps its draft held: the resend is 409 and the provider is called once', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	let lost = false, readFails = false;
	const DB = f.env.DB;
	const wrap = (statement, sql, args = []) => new Proxy(statement, { get(target, name) {
		if (name === '__args') return args;
		const value = target[name];
		if (name === 'bind') return (...bound) => wrap(value.apply(target, bound), sql, bound);
		if (['first', 'run', 'all', 'raw'].includes(name)) return async (...rest) => {
			if (readFails && /^\s*select "status" from "outbound_jobs"/i.test(sql)) { readFails = false; throw new Error('Synthetic D1 read failure'); }
			return value.apply(target, rest);
		};
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	f.env.DB = new Proxy(DB, { get(target, name) {
		if (name === 'prepare') return sql => wrap(target.prepare(sql), sql);
		if (name === 'batch') return async statements => {
			const results = await target.batch(statements);
			if (!lost && statements.some(statement => statement.__args?.includes('post_send_pending:audit,webhook'))) {
				lost = true; readFails = true;
				throw new Error('Synthetic lost D1 response');
			}
			return results;
		};
		const value = target[name];
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	const first = await send(draftId);
	assert.ok(lost, 'the acceptance was committed and its answer lost');
	assert.equal((await first.json()).code, 'delivery_status_pending');
	assert.equal(f.row("SELECT status FROM messages WHERE id<>? AND direction='outbound'", draftId).status, 'sent', 'the acceptance is recorded');
	const resend = await send(draftId);
	assert.equal(resend.status, 409, JSON.stringify(await resend.clone().json()));
	assert.equal((await resend.json()).error, 'This draft was already sent');
	assert.equal(f.sent.length, 1, 'the provider is called once');
});

// R4-2b. Removing the file a send holds must not let the draft go a second time.
test('removing the held file of a draft while its first send is under way is refused, and so is sending it again: one provider call', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	const hold = holdFirstProviderCall();
	const first = send(draftId);
	await hold.reached;
	const removed = await app.deleteDraftAttachment(new Request(`https://mailflare.test/api/drafts/${draftId}/attachments/att_big`, { method: 'DELETE' }), { params: Promise.resolve({ id: draftId, attachmentId: 'att_big' }) });
	assert.equal(removed.status, 409, JSON.stringify(await removed.clone().json()));
	assert.equal((await removed.json()).error, 'This draft was already sent');
	assert.deepEqual(references(f, draftId), ['att_big'], 'the draft keeps its held reference');
	const second = await send(draftId);
	assert.equal(second.status, 409, JSON.stringify(await second.clone().json()));
	hold.release();
	await ok(await first);
	assert.equal(f.sent.length, 1, 'exactly one provider call');
});

// R4-2b, interleaved (Sol r5): the DELETE checks for a hold, a send then publishes its hold, the DELETE goes on.
test('a file removal that checked before a send held the draft still leaves the held reference: 409, one provider call', async t => {
	const f = await fixture(t);
	const draftId = await f.draft();
	await f.addFile(draftId, { id: 'att_big', filename: 'Video.mp4', declared: 60_000_000, linkedRead: true });
	let pause, reachedDelete;
	const deleteReached = new Promise(resolve => { reachedDelete = resolve; });
	const deleteGate = new Promise(resolve => { pause = resolve; });
	let gated = false;
	const DB = f.env.DB;
	const gate = statement => new Proxy(statement, { get(target, name) {
		const value = target[name];
		if (name === 'bind') return (...args) => gate(value.apply(target, args));
		if (['all', 'raw', 'run', 'first'].includes(name)) return async (...args) => { reachedDelete(); await deleteGate; return value.apply(target, args); };
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	f.env.DB = new Proxy(DB, { get(target, name) {
		if (name === 'prepare') return sql => {
			const statement = target.prepare(sql);
			if (!gated && /^delete from "message_attachments"/i.test(sql)) { gated = true; return gate(statement); }
			return statement;
		};
		const value = target[name];
		return typeof value === 'function' ? value.bind(target) : value;
	} });
	const removal = app.deleteDraftAttachment(new Request(`https://mailflare.test/api/drafts/${draftId}/attachments/att_big`, { method: 'DELETE' }), { params: Promise.resolve({ id: draftId, attachmentId: 'att_big' }) });
	await deleteReached;
	const hold = holdFirstProviderCall();
	const first = send(draftId);
	await hold.reached;
	pause();
	const removed = await removal;
	assert.equal(removed.status, 409, JSON.stringify(await removed.clone().json()));
	assert.deepEqual(references(f, draftId), ['att_big'], 'the draft keeps its held reference');
	const second = await send(draftId);
	assert.equal(second.status, 409, JSON.stringify(await second.clone().json()));
	hold.release();
	await ok(await first);
	assert.equal(f.sent.length, 1, 'exactly one provider call');
});
