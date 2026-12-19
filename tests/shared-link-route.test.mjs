// The sender's view of a message's download link: GET /api/messages/[id]/shared-link shows it,
// DELETE ends it, and the reader's detail and thread payloads carry it for outbound mail.
// Real routes over local SQLite with the actual migrations; only the session is a stand-in.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = process.cwd(), dir = mkdtempSync(join(root, 'node_modules', 'shared-link-route-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const auth = join(dir, 'auth.ts');
writeFileSync(auth, 'export const requireUser=async()=>globalThis.__sharedLinkUser;export const getCurrentUser=requireUser;export const resolveCurrentUser=async()=>({user:globalThis.__sharedLinkUser});');
const headersMock = join(dir, 'headers.ts');
writeFileSync(headersMock, 'export const cookies=async()=>({get:()=>undefined});export const headers=async()=>new Headers();');
await build({
	stdin: { contents: `
		export {SqliteDatabase} from './server/runtime/sqlite-database';
		export {applyMigrations} from './server/runtime/migrate';
		export {ensureSharedLink} from './src/lib/email/shared-links';
		export {GET as getSharedLink, DELETE as endSharedLink} from './src/app/api/messages/[messageId]/shared-link/route';
		export {GET as getThread} from './src/app/api/messages/[messageId]/thread/route';
		export {GET as getDetail} from './src/app/api/messages/[messageId]/route';
		export {GET as getMetadata} from './src/app/api/messages/[messageId]/metadata/route';
		export {handleFilesHostRequest} from './src/lib/files-host/handler';
	`, resolveDir: root },
	outfile: join(dir, 'entry.mjs'), bundle: true, format: 'esm', platform: 'node', packages: 'external', tsconfig: 'tsconfig.json',
	alias: { '@/lib/auth/cookies': auth, 'cloudflare:workers': './server/runtime/cloudflare-workers.ts', 'next/headers': headersMock, 'next/server': 'next/server.js' },
	logLevel: 'silent',
});
const app = await import(pathToFileURL(join(dir, 'entry.mjs')).href);

const FILES_ORIGIN = 'https://files.example.test';
const DAY = 24 * 60 * 60_000;
const users = {
	owner: { id: 'owner', role: 'user', email: 'owner@example.test' },
	reader: { id: 'reader', role: 'user', email: 'reader@example.test' },
	sender: { id: 'sender', role: 'user', email: 'sender@example.test' },
	stranger: { id: 'stranger', role: 'user', email: 'stranger@example.test' },
};

async function fixture(t) {
	const DB = new app.SqliteDatabase(':memory:');
	t.after(() => DB.db.close());
	await app.applyMigrations(DB, join(root, 'drizzle/migrations'));
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,role,created_at) VALUES
		('owner','owner@example.test','x','Owner','user',1),
		('reader','reader@example.test','x','Reader','user',1),
		('sender','sender@example.test','x','Sender','user',1),
		('stranger','stranger@example.test','x','Stranger','user',1);
	INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES('domain','owner','example.test','zone','active',1);
	INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES('box','owner','domain','team','shared',1);
	INSERT INTO mailbox_access(id,mailbox_id,user_id,permission,created_at) VALUES
		('grant-read','box','reader','read_only',1),
		('grant-send','box','sender','send_as',1);
	INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,subject,status,thread_id,created_at) VALUES
		('sent','owner','box','outbound','team@example.test','maya@partner.test','Unterlagen','sent','thread',1),
		('reply','owner','box','inbound','maya@partner.test','team@example.test','Re: Unterlagen','received','thread',2),
		('forward','owner','box','outbound','team@example.test','lea@partner.test','Fwd: Unterlagen','sent','thread',3),
		('plain','owner','box','outbound','team@example.test','lea@partner.test','Ohne Link','sent','thread',4);
	INSERT INTO message_attachments(id,message_id,r2_key,filename,content_type,size,delivery,created_at) VALUES
		('video','sent','attachments/sent/video','Video.mp4','video/mp4',60000000,'link',1),
		('note','sent','attachments/sent/note','Note.txt','text/plain',1000,'attached',2);
	INSERT INTO message_linked_files(message_id,attachment_id,created_at) VALUES ('forward','video',3);`);
	const objects = new Map([['attachments/sent/video', new Uint8Array(32).fill(7).buffer]]);
	const env = {
		DB, FILES_ORIGIN,
		BUCKET: {
			get: async key => objects.has(key) ? { size: objects.get(key).byteLength, body: new Response(objects.get(key)).body, arrayBuffer: async () => objects.get(key).slice(0) } : null,
			head: async key => objects.has(key) ? { size: objects.get(key).byteLength } : null,
			put: async () => {}, delete: async () => {}, list: async () => ({ objects: [], truncated: false }),
		},
	};
	globalThis.__mailflareNodeEnv = env;
	globalThis.__sharedLinkUser = users.owner;
	t.after(() => { delete globalThis.__mailflareNodeEnv; delete globalThis.__sharedLinkUser; });
	const sentLink = await app.ensureSharedLink(env, { messageId: 'sent', userId: 'owner', attachmentIds: ['video'], expiryDays: 30 });
	const forwardLink = await app.ensureSharedLink(env, { messageId: 'forward', userId: 'owner', attachmentIds: ['video'], expiryDays: 7 });
	DB.db.exec(`UPDATE shared_link_files SET download_count=3 WHERE attachment_id='video' AND link_id=(SELECT id FROM shared_links WHERE message_id='sent')`);
	const row = (sql, ...args) => DB.db.prepare(sql).get(...args);
	return { DB, env, row, sentLink, forwardLink };
}

const as = user => { globalThis.__sharedLinkUser = users[user]; };
const params = messageId => ({ params: Promise.resolve({ messageId }) });
const request = (path, method = 'GET') => new Request(`https://mailflare.test${path}`, { method });
const getLink = messageId => app.getSharedLink(request(`/api/messages/${messageId}/shared-link`), params(messageId));
const endLink = messageId => app.endSharedLink(request(`/api/messages/${messageId}/shared-link`, 'DELETE'), params(messageId));

test('GET returns url, expiry and counts for the owner', async t => {
	const f = await fixture(t);
	const response = await getLink('sent');
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('cache-control'), 'private, no-store');
	const { sharedLink } = await response.json();
	assert.equal(sharedLink.url, `${FILES_ORIGIN}/d/${f.sentLink.token}`);
	assert.equal(sharedLink.expiresAt, f.sentLink.expiresAt.toISOString());
	assert.ok(Math.abs(new Date(sharedLink.expiresAt).getTime() - (Date.now() + 30 * DAY)) < 60_000);
	assert.equal(sharedLink.revokedAt, null);
	assert.deepEqual(sharedLink.files, [{ attachmentId: 'video', messageId: 'sent', filename: 'Video.mp4', type: 'video/mp4', size: 60000000, downloadCount: 3 }]);

	// A forward's referenced file names the message that owns it, so the reader downloads it from there.
	const forwarded = await (await getLink('forward')).json();
	assert.deepEqual(forwarded.sharedLink.files.map(file => [file.attachmentId, file.messageId, file.downloadCount]), [['video', 'sent', 0]]);

	// A read-only member may look; a message without a link or a user without access gets 404.
	as('reader');
	assert.equal((await getLink('sent')).status, 200);
	assert.equal((await getLink('plain')).status, 404);
	assert.equal((await getLink('missing')).status, 404);
	as('stranger');
	assert.equal((await getLink('sent')).status, 404);
	globalThis.__sharedLinkUser = undefined;
	assert.equal((await getLink('sent')).status, 401);
});

test('a read-only shared mailbox user gets 403 on DELETE', async t => {
	const f = await fixture(t);
	as('reader');
	const response = await endLink('sent');
	assert.equal(response.status, 403);
	assert.ok((await response.json()).error);
	assert.equal(f.row(`SELECT revoked_at FROM shared_links WHERE message_id='sent'`).revoked_at, null);
	as('stranger');
	assert.equal((await endLink('sent')).status, 404, 'no access answers as if there were no message');
	assert.equal(f.row(`SELECT revoked_at FROM shared_links WHERE message_id='sent'`).revoked_at, null);
	as('sender');
	assert.equal((await endLink('sent')).status, 200, 'a member who may send from the mailbox can end it');
});

test('DELETE sets revokedAt and the files host then answers the expired page', async t => {
	const f = await fixture(t);
	const filesGet = path => app.handleFilesHostRequest(new Request(`${FILES_ORIGIN}${path}`, { headers: { 'Accept-Language': 'en' } }), f.env, { waitUntil: () => {} });
	assert.equal((await filesGet(`/d/${f.sentLink.token}`)).status, 200, 'live before');

	const response = await endLink('sent');
	assert.equal(response.status, 200);
	const { sharedLink } = await response.json();
	assert.ok(sharedLink.revokedAt, 'the answer carries the ended link');
	assert.ok(f.row(`SELECT revoked_at FROM shared_links WHERE message_id='sent'`).revoked_at > 0);

	const page = await filesGet(`/d/${f.sentLink.token}`);
	assert.equal(page.status, 404);
	const unknown = await filesGet('/d/unknown-token');
	assert.equal(await page.text(), await unknown.text(), 'the same neutral page as an unknown link');
	assert.equal((await filesGet(`/d/${f.sentLink.token}/video`)).status, 404, 'no file either');
	assert.equal((await filesGet(`/d/${f.forwardLink.token}`)).status, 200, "the forward's own link is untouched");

	// Ending again is harmless and still reports the ended link.
	const again = await endLink('sent');
	assert.equal(again.status, 200);
	assert.ok((await again.json()).sharedLink.revokedAt);
	assert.equal((await endLink('plain')).status, 404, 'a message without a link');
});

test('the detail and metadata payloads carry sharedLink only for outbound mail with a link', async t => {
	await fixture(t);
	const detail = await (await app.getDetail(request('/api/messages/sent'), params('sent'))).json();
	assert.equal(detail.sharedLink.url.startsWith(`${FILES_ORIGIN}/d/`), true);
	assert.deepEqual(detail.sharedLink.files.map(file => file.attachmentId), ['video']);
	const plain = await (await app.getDetail(request('/api/messages/plain'), params('plain'))).json();
	assert.equal('sharedLink' in plain, false);
	const inbound = await (await app.getDetail(request('/api/messages/reply'), params('reply'))).json();
	assert.equal('sharedLink' in inbound, false);
	const metadata = await (await app.getMetadata(request('/api/messages/sent/metadata'), params('sent'))).json();
	assert.equal(metadata.sharedLink.files[0].downloadCount, 3);
});

test('the thread payload carries each outbound message its own link', async t => {
	const f = await fixture(t);
	const response = await app.getThread(request('/api/messages/reply/thread?view=headers'), params('reply'));
	assert.equal(response.status, 200);
	const byId = Object.fromEntries((await response.json()).messages.map(message => [message.id, message]));
	assert.equal(byId.sent.sharedLink.url, `${FILES_ORIGIN}/d/${f.sentLink.token}`);
	assert.equal(byId.sent.sharedLink.files[0].downloadCount, 3);
	assert.equal(byId.forward.sharedLink.url, `${FILES_ORIGIN}/d/${f.forwardLink.token}`);
	assert.deepEqual(byId.forward.sharedLink.files.map(file => file.messageId), ['sent']);
	assert.equal('sharedLink' in byId.plain, false);
	assert.equal('sharedLink' in byId.reply, false);
	// The sent message's own row is still in its attachment list for the ordinary download route.
	assert.deepEqual(byId.sent.attachments.map(attachment => attachment.id).sort(), ['note', 'video']);
});
