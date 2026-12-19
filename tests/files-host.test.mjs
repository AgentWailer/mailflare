// The public files host (src/lib/files-host/*, worker.ts): only the download page and the file are
// reachable, decided before vinext; ranges, counting, neutral expired page and the rate limit.
// Local SQLite with the real migrations and the file-backed R2 bucket from server/runtime.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = process.cwd(), dir = mkdtempSync(join(root, 'node_modules', 'files-host-'));
after(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(join(dir, 'vinext.mjs'), 'export default {fetch:async(request)=>{(globalThis.__vinextCalls??=[]).push(new URL(request.url).pathname);return new Response("app",{headers:{"Set-Cookie":"ep_session=x"}});}};');
// getEnv() in the catalogue loader reads this env; each fixture puts an ASSETS binding on it.
writeFileSync(join(dir, 'workers.mjs'), 'export const env=(globalThis.__workersEnv??={});export class DurableObject{};');
writeFileSync(join(dir, 'headers.mjs'), 'export async function cookies(){return {get:()=>undefined};}export async function headers(){return new Headers();}');
await build({
	stdin: { contents: `
		export {SqliteDatabase} from './server/runtime/sqlite-database';
		export {applyMigrations} from './server/runtime/migrate';
		export {FileBucket} from './server/runtime/file-bucket';
		export {ensureSharedLink} from './src/lib/email/shared-links';
		export * from './src/lib/files-host/handler';
		export * from './src/lib/files-host/range-utils';
		export {default as worker} from './worker.ts';
	`, resolveDir: root },
	outfile: join(dir, 'entry.mjs'), bundle: true, format: 'esm', platform: 'node', packages: 'external', tsconfig: 'tsconfig.json',
	alias: { 'cloudflare:workers': join(dir, 'workers.mjs'), 'vinext/server/fetch-handler': join(dir, 'vinext.mjs'), 'next/headers': join(dir, 'headers.mjs'), 'next/server': 'next/server.js' },
	logLevel: 'silent',
});
const app = await import(pathToFileURL(join(dir, 'entry.mjs')).href);

const FILES = 'https://files.example.test';
const BYTES = Buffer.from(Array.from({ length: 1000 }, (_, index) => index % 251));
const deCatalog = JSON.parse(readFileSync(join(root, 'public/locales/de.json'), 'utf8'));
const pending = [];
const ctx = { waitUntil: promise => pending.push(promise), passThroughOnException: () => {} };
const assetsFromDisk = { fetch: async url => {
	const path = new URL(url).pathname;
	if (!/^\/locales\/[\w-]+\.json$/.test(path)) return new Response('missing', { status: 404 });
	try { return new Response(readFileSync(join(root, 'public', path))); } catch { return new Response('missing', { status: 404 }); }
} };
const PAGE_HEADERS = {
	'cache-control': 'private, no-store',
	'x-robots-tag': 'noindex',
	'referrer-policy': 'no-referrer',
	'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; frame-ancestors 'none'",
};

async function fixture(t, extra = {}) {
	const DB = new app.SqliteDatabase(':memory:');
	const bucketDir = mkdtempSync(join(dir, 'bucket-'));
	t.after(() => { DB.db.close(); rmSync(bucketDir, { recursive: true, force: true }); });
	await app.applyMigrations(DB, join(root, 'drizzle/migrations'));
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,role,created_at) VALUES('owner','owner@example.test','x','Owner','user',1);
	INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES('domain','owner','example.test','zone','active',1);
	INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES('box','owner','domain','owner','personal',1);
	INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,subject,status,created_at) VALUES
		('sent','owner','box','outbound','Owner <owner@example.test>','maya@partner.test','Geheimes Projekt Falke','sent',1),
		('other','owner','box','inbound','stranger@else.test','owner@example.test','Other','received',1);
	INSERT INTO message_attachments(id,message_id,r2_key,filename,content_type,size,delivery,created_at) VALUES
		('video','sent','attachments/sent/video','Film <Sommer> & "Strand".mp4','text/html',1000,'link',1),
		('pdf','sent','attachments/sent/pdf','Plan.pdf','application/pdf',9000000,'link',2),
		('private','other','attachments/other/private','Vertrag.pdf','application/pdf',1000,'attached',3);`);
	const BUCKET = new app.FileBucket(bucketDir);
	await BUCKET.put('attachments/sent/video', BYTES);
	await BUCKET.put('attachments/other/private', BYTES);
	const env = { DB, BUCKET, FILES_ORIGIN: FILES, ...extra };
	const { token, expiresAt } = await app.ensureSharedLink(env, { messageId: 'sent', userId: 'owner', attachmentIds: ['video', 'pdf'], expiryDays: 30 });
	globalThis.__vinextCalls = [];
	globalThis.__workersEnv.ASSETS = assetsFromDisk;
	const fetch = (path, init = {}) => app.worker.fetch(new Request(`${FILES}${path}`, init), env, ctx);
	const count = async () => {
		await Promise.all(pending.splice(0));
		return DB.db.prepare(`SELECT download_count AS n FROM shared_link_files WHERE attachment_id='video'`).get().n;
	};
	return { env, DB, token, expiresAt, fetch, count };
}

test('isFilesHost matches only the host of FILES_ORIGIN, and is off without it', () => {
	assert.equal(app.isFilesHost(new Request(`${FILES}/d/x`), { FILES_ORIGIN: FILES }), true);
	assert.equal(app.isFilesHost(new Request('https://mail.example.test/d/x'), { FILES_ORIGIN: FILES }), false);
	assert.equal(app.isFilesHost(new Request(`${FILES}/d/x`), {}), false);
	assert.equal(app.isFilesHost(new Request(`${FILES}/d/x`), { FILES_ORIGIN: '' }), false);
});

test('without FILES_ORIGIN the request reaches the app as before', async t => {
	const f = await fixture(t, { FILES_ORIGIN: undefined });
	const response = await f.fetch(`/d/${f.token}`);
	assert.equal(await response.text(), 'app');
	assert.deepEqual(globalThis.__vinextCalls, [`/d/${f.token}`]);
});

test('every other path on the files host is a plain 404 decided before vinext', async t => {
	const f = await fixture(t);
	const cases = [
		['/'], ['/login'], ['/api/auth/me'], ['/api/send', { method: 'POST' }], ['/api/realtime', { headers: { Upgrade: 'websocket' } }],
		['/_next/data/x'], ['/d'], ['/d/'], [`/d/${f.token}/x/y`], [`/d/${f.token}`, { method: 'POST' }], [`/d/${f.token}/video`, { method: 'PUT' }], [`/d/${f.token}`, { method: 'HEAD' }], ['/inbox'],
	];
	for (const [path, init] of cases) {
		const response = await f.fetch(path, init);
		assert.equal(response.status, 404, path);
		assert.equal(response.headers.get('set-cookie'), null, path);
		assert.ok((await response.text()).length < 20, path);
		assert.equal(response.headers.get('cache-control'), 'private, no-store', path);
	}
	assert.deepEqual(globalThis.__vinextCalls, []);
});

test('the files host is recognised on any port, with a trailing dot and in any letter case', async t => {
	const f = await fixture(t);
	const hosts = ['https://files.example.test:8443', 'https://files.example.test:2053', 'http://files.example.test:8080', 'https://files.example.test.', 'https://files.example.test..', 'https://files.example.test...:8443', 'https://FILES.Example.TEST'];
	for (const host of hosts) {
		assert.equal(app.isFilesHost(new Request(`${host}/login`), { FILES_ORIGIN: FILES }), true, host);
		for (const path of ['/api/auth/me', '/login']) {
			const response = await app.worker.fetch(new Request(`${host}${path}`), f.env, ctx);
			assert.equal(response.status, 404, `${host}${path}`);
			assert.equal(response.headers.get('set-cookie'), null, `${host}${path}`);
		}
	}
	assert.deepEqual(globalThis.__vinextCalls, [], 'no request reached the app');
	assert.equal(app.isFilesHost(new Request('https://files.example.test.evil.test/login'), { FILES_ORIGIN: FILES }), false);
	assert.equal(app.isFilesHost(new Request('https://mail.example.test:8443/login'), { FILES_ORIGIN: FILES }), false);
	assert.equal(app.isFilesHost(new Request(`${FILES}/login`), { FILES_ORIGIN: 'not a url' }), false);
	// Trailing dots in the configured origin name the same host too.
	for (const origin of ['https://files.example.test.', 'https://files.example.test..']) {
		assert.equal(app.isFilesHost(new Request(`${FILES}/login`), { FILES_ORIGIN: origin }), true, origin);
		assert.equal(app.isFilesHost(new Request('https://files.example.test../login'), { FILES_ORIGIN: origin }), true, origin);
		assert.equal(app.isFilesHost(new Request('https://mail.example.test/login'), { FILES_ORIGIN: origin }), false, origin);
	}
});

test('the download page lists files, sizes and expiry, never the subject', async t => {
	const f = await fixture(t);
	const response = await f.fetch(`/d/${f.token}`, { headers: { 'Accept-Language': 'en-US,en;q=0.9' } });
	assert.equal(response.status, 200);
	assert.match(response.headers.get('content-type'), /^text\/html; charset=utf-8$/);
	for (const [name, value] of Object.entries(PAGE_HEADERS)) assert.equal(response.headers.get(name), value, name);
	assert.equal(response.headers.get('set-cookie'), null);
	const html = await response.text();
	assert.ok(html.includes('Film &lt;Sommer&gt; &amp; &quot;Strand&quot;.mp4'), 'filename escaped');
	assert.ok(!html.includes('<Sommer>'));
	assert.ok(html.includes('Plan.pdf'));
	assert.ok(html.includes(`href="/d/${f.token}/video"`));
	assert.ok(html.includes('1000 B') || html.includes('1 KB'), 'size of the small file');
	assert.ok(html.includes('9 MB'), 'size of the pdf');
	assert.ok(html.includes(`datetime="${f.expiresAt.toISOString().slice(0, 10)}"`), 'expiry date');
	assert.ok(html.includes('owner@example.test'), 'sender address');
	assert.ok(html.includes('Mailflare'));
	assert.ok(!html.includes('Geheimes Projekt Falke'), 'no subject');
	assert.ok(!/<script/i.test(html), 'no scripts');
	assert.match(html, /<html lang="en">/);
	const german = await (await f.fetch(`/d/${f.token}`, { headers: { 'Accept-Language': 'de-DE,de;q=0.9,en;q=0.5' } })).text();
	assert.match(german, /<html lang="de">/);
	assert.ok(german.includes('Herunterladen'));
});

test('expired, unknown and emptied links answer the same neutral 404 page', async t => {
	const f = await fixture(t);
	const page = async (token, language) => {
		const response = await f.fetch(`/d/${token}`, { headers: { 'Accept-Language': language } });
		assert.equal(response.status, 404);
		for (const [name, value] of Object.entries(PAGE_HEADERS)) assert.equal(response.headers.get(name), value, name);
		return response.text();
	};
	const unknownDe = await page('unknown-token', 'de-DE,de;q=0.9');
	const unknownEn = await page('unknown-token', 'en-GB');
	assert.ok(unknownDe.includes('Dieser Link ist abgelaufen'));
	assert.ok(unknownEn.includes('This link has expired'));
	assert.ok(!unknownDe.includes('Geheimes') && !unknownDe.includes('owner@example.test'));

	f.DB.db.exec(`UPDATE message_attachments SET trashed_at=1 WHERE message_id='sent'`);
	assert.equal(await page(f.token, 'de-DE,de;q=0.9'), unknownDe, 'a link whose files are all trashed');
	f.DB.db.exec(`UPDATE message_attachments SET trashed_at=NULL; UPDATE shared_links SET expires_at=${Math.floor(Date.now() / 1000) - 1}`);
	assert.equal(await page(f.token, 'de-DE,de;q=0.9'), unknownDe, 'expired');
	assert.equal(await page(f.token, 'en-GB'), unknownEn, 'expired, English');
	assert.equal((await f.fetch(`/d/${f.token}/video`)).status, 404, 'no file from an expired link');
});

test('a file streams with download headers', async t => {
	const f = await fixture(t);
	const response = await f.fetch(`/d/${f.token}/video`);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('content-length'), '1000');
	assert.match(response.headers.get('etag'), /^".+"$/);
	assert.equal(response.headers.get('accept-ranges'), 'bytes');
	assert.equal(response.headers.get('content-type'), 'application/octet-stream');
	assert.equal(response.headers.get('content-disposition'), `attachment; filename="Film <Sommer> & _Strand_.mp4"; filename*=UTF-8''${encodeURIComponent('Film <Sommer> & "Strand".mp4')}`);
	assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox");
	assert.equal(response.headers.get('cache-control'), 'private, no-store');
	assert.equal(response.headers.get('x-robots-tag'), 'noindex');
	assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
	assert.equal(response.headers.get('set-cookie'), null);
	assert.deepEqual(Buffer.from(await response.arrayBuffer()), BYTES);
});

test('ranges answer 206 with the right bytes, or 416', async t => {
	const f = await fixture(t);
	const get = range => f.fetch(`/d/${f.token}/video`, { headers: { Range: range } });
	let response = await get('bytes=0-9');
	assert.equal(response.status, 206);
	assert.equal(response.headers.get('content-range'), 'bytes 0-9/1000');
	assert.equal(response.headers.get('content-length'), '10');
	assert.deepEqual(Buffer.from(await response.arrayBuffer()), BYTES.subarray(0, 10));
	response = await get('bytes=100-');
	assert.equal(response.status, 206);
	assert.equal(response.headers.get('content-range'), 'bytes 100-999/1000');
	assert.deepEqual(Buffer.from(await response.arrayBuffer()), BYTES.subarray(100));
	response = await get('bytes=-5');
	assert.equal(response.status, 206);
	assert.equal(response.headers.get('content-range'), 'bytes 995-999/1000');
	assert.deepEqual(Buffer.from(await response.arrayBuffer()), BYTES.subarray(995));
	response = await get('bytes=1000-');
	assert.equal(response.status, 416);
	assert.equal(response.headers.get('content-range'), 'bytes */1000');
	response = await get('bytes=0-1,5-9');
	assert.equal(response.status, 200, 'multi-range gets the whole file');
	assert.equal(response.headers.get('content-length'), '1000');
});

test('parseRange covers the single-range forms', () => {
	assert.equal(app.parseRange(null, 100), null);
	assert.deepEqual(app.parseRange('bytes=0-9', 100), { start: 0, end: 9 });
	assert.deepEqual(app.parseRange('bytes=10-', 100), { start: 10, end: 99 });
	assert.deepEqual(app.parseRange('bytes=90-500', 100), { start: 90, end: 99 });
	assert.deepEqual(app.parseRange('bytes=-5', 100), { start: 95, end: 99 });
	assert.deepEqual(app.parseRange('bytes=-500', 100), { start: 0, end: 99 });
	assert.equal(app.parseRange('bytes=100-', 100), 'unsatisfiable');
	assert.equal(app.parseRange('bytes=-0', 100), 'unsatisfiable');
	assert.equal(app.parseRange('bytes=0-1,4-5', 100), null);
	assert.equal(app.parseRange('bytes=9-3', 100), null);
	assert.equal(app.parseRange('items=0-1', 100), null);
	assert.equal(app.parseRange('bytes=abc', 100), null);
	assert.equal(app.parseRange('bytes=0-', 0), 'unsatisfiable');
});

test('only a request starting at byte 0 counts as a download', async t => {
	const f = await fixture(t);
	assert.equal(await f.count(), 0);
	await (await f.fetch(`/d/${f.token}/video`)).arrayBuffer();
	assert.equal(await f.count(), 1);
	await (await f.fetch(`/d/${f.token}/video`, { headers: { Range: 'bytes=100-' } })).arrayBuffer();
	assert.equal(await f.count(), 1);
	await (await f.fetch(`/d/${f.token}/video`, { headers: { Range: 'bytes=0-' } })).arrayBuffer();
	assert.equal(await f.count(), 2);
	await f.fetch(`/d/${f.token}/video`, { headers: { Range: 'bytes=5000-' } });
	assert.equal(await f.count(), 2, 'a 416 does not count');
});

test('a file outside the link is 404 under a valid token', async t => {
	const f = await fixture(t);
	assert.equal((await f.fetch(`/d/${f.token}/private`)).status, 404, 'attachment of another message');
	assert.equal((await f.fetch(`/d/${f.token}/missing`)).status, 404, 'unknown attachment');
	f.DB.db.exec(`UPDATE message_attachments SET trashed_at=1 WHERE id='video'`);
	assert.equal((await f.fetch(`/d/${f.token}/video`)).status, 404, 'trashed attachment');
});

test('the rate limit charges every routed request before any database work, so a limited client learns nothing about a token', async t => {
	const keys = [];
	let allow = false;
	const f = await fixture(t, { FILES_RATE_LIMIT: { limit: async ({ key }) => { keys.push(key); return { success: allow }; } } });
	const queries = [t.mock.method(f.env.DB, 'prepare'), t.mock.method(f.env.DB, 'batch')];
	const ip = { 'CF-Connecting-IP': '203.0.113.7' };
	const routed = [
		[`/d/${f.token}`], ['/d/unknown-token'],
		[`/d/${f.token}/video`], ['/d/unknown-token/video'], [`/d/${f.token}/private`],
		[`/d/${f.token}/video`, { headers: { Range: 'bytes=100-199' } }],
		[`/d/${f.token}/video`, { method: 'HEAD' }], ['/d/unknown-token/video', { method: 'HEAD' }],
	];
	for (const [path, init = {}] of routed) {
		const response = await f.fetch(path, { ...init, headers: { ...ip, ...init.headers } });
		assert.equal(response.status, 429, `${init.method ?? 'GET'} ${path}`);
		assert.equal(response.headers.get('cache-control'), 'private, no-store', path);
	}
	assert.deepEqual(queries.map(query => query.mock.callCount()), [0, 0], 'no database query while the client is limited');
	assert.equal(keys.length, routed.length, 'every routed request is charged');
	assert.ok(keys.every(key => key === 'files:203.0.113.7'));
	assert.equal((await f.fetch('/login', { headers: ip })).status, 404);
	assert.equal(keys.length, routed.length, 'a path the host does not serve is not charged');
	allow = true;
	assert.equal((await f.fetch(`/d/${f.token}/video`, { headers: ip })).status, 200, 'once allowed, the file is served');
	assert.ok(queries[0].mock.callCount() > 0, 'the probe sees the queries of a served request');
	assert.equal(await f.count(), 1);
});

test('HEAD on a file answers the GET headers without a body and without counting', async t => {
	const f = await fixture(t);
	const response = await f.fetch(`/d/${f.token}/video`, { method: 'HEAD' });
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('content-length'), '1000');
	assert.equal(response.headers.get('accept-ranges'), 'bytes');
	assert.match(response.headers.get('etag'), /^".+"$/);
	assert.equal(response.headers.get('content-type'), 'application/octet-stream');
	assert.match(response.headers.get('content-disposition'), /^attachment;/);
	assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox");
	assert.equal(response.body, null);
	const ranged = await f.fetch(`/d/${f.token}/video`, { method: 'HEAD', headers: { Range: 'bytes=0-9' } });
	assert.equal(ranged.status, 206);
	assert.equal(ranged.headers.get('content-range'), 'bytes 0-9/1000');
	assert.equal(await f.count(), 0);
	assert.equal((await f.fetch('/d/unknown-token/video', { method: 'HEAD' })).status, 404);
});

test('a database failure is a plain 500 with the files-host headers', async t => {
	const f = await fixture(t);
	const errors = t.mock.method(console, 'error', () => {});
	f.env.DB = { prepare() { throw new Error('D1 unavailable'); }, batch() { throw new Error('D1 unavailable'); } };
	for (const path of [`/d/${f.token}`, `/d/${f.token}/video`]) {
		const response = await f.fetch(path);
		assert.equal(response.status, 500, path);
		for (const name of ['cache-control', 'x-robots-tag', 'referrer-policy']) assert.equal(response.headers.get(name), PAGE_HEADERS[name], `${path} ${name}`);
		assert.equal(response.headers.get('content-security-policy'), "default-src 'none'");
		assert.equal(response.headers.get('set-cookie'), null);
		const body = await response.text();
		assert.ok(body.length < 40 && !body.includes('D1'), body);
	}
	assert.ok(errors.mock.callCount() >= 2);
});

test('the German page copy comes from the catalogue, English when it cannot be read', async t => {
	const f = await fixture(t);
	const german = { 'Accept-Language': 'de-DE,de;q=0.9' };
	const page = await (await f.fetch(`/d/${f.token}`, { headers: german })).text();
	for (const key of ['filesPage.download', 'filesPage.title']) assert.ok(page.includes(deCatalog[key]), key);
	assert.ok(page.includes(deCatalog['filesPage.heading'].replace('{sender}', 'owner@example.test')));
	const expired = await (await f.fetch('/d/unknown-token', { headers: german })).text();
	assert.ok(expired.includes(deCatalog['filesPage.expiredHeading']));
	assert.ok(expired.includes(deCatalog['filesPage.expiredBody']));
	t.mock.method(console, 'warn', () => {});
	globalThis.__workersEnv.ASSETS = { fetch: async () => new Response('gone', { status: 500 }) };
	const fallback = await (await f.fetch('/d/unknown-token', { headers: german })).text();
	assert.match(fallback, /<html lang="en">/);
	assert.ok(fallback.includes('This link has expired'));
});

test('a missing or failing limiter means no limit', async t => {
	const f = await fixture(t, { FILES_RATE_LIMIT: { limit: async () => { throw new Error('down'); } } });
	assert.equal((await f.fetch(`/d/${f.token}`)).status, 200);
});
