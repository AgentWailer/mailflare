// The iPhone app sends a written message as JSON: a server draft first (POST /api/drafts with the
// message id as requestId), then POST /api/send with draftId and its files as base64
// (ios/MailflareKit/Sources/MailflareKit/API/APIClient.swift). Real routes, real sendEmail and
// storage over local SQLite with the actual migrations; only the provider is a probe.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = process.cwd(), dir = mkdtempSync(join(root, 'node_modules', 'app-send-attachments-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const auth = join(dir, 'auth.ts');
writeFileSync(auth, 'export const requireUser=async()=>globalThis.__appSendUser;export const getCurrentUser=requireUser;export const resolveCurrentUser=async()=>({user:globalThis.__appSendUser});');
const mocks = {
	'@/lib/email/outbound-provider': 'export const getOutboundProviderConfig=async()=>({provider:"resend"});export const sendThroughProvider=async(_env,_provider,message)=>{globalThis.__appSendProvider.push(message);return {messageId:"<provider-1@example.test>"};};',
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
	`, resolveDir: root },
	outfile: join(dir, 'entry.mjs'), bundle: true, format: 'esm', platform: 'node', packages: 'external', tsconfig: 'tsconfig.json',
	alias: { '@/lib/auth/cookies': auth, 'cloudflare:workers': './server/runtime/cloudflare-workers.ts', 'next/headers': 'next/headers.js', 'next/server': 'next/server.js' },
	plugins: [{ name: 'no-external-delivery', setup(b) {
		b.onResolve({ filter: /^@\/lib\/(email\/(outbound-provider|webhooks)|mailboxes\/audit|contacts\/gravatar)$/ }, args => ({ path: args.path, namespace: 'mock' }));
		b.onLoad({ filter: /.*/, namespace: 'mock' }, args => ({ contents: mocks[args.path], loader: 'js' }));
	} }],
	logLevel: 'silent',
});
const app = await import(pathToFileURL(join(dir, 'entry.mjs')).href);

async function fixture(t) {
	const DB = new app.SqliteDatabase(':memory:');
	t.after(() => DB.db.close());
	await app.applyMigrations(DB, join(root, 'drizzle/migrations'));
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,role,created_at) VALUES('owner','owner@example.test','x','Owner','user',1);
	INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES('domain','owner','example.test','zone','active',1);
	INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES('box','owner','domain','owner','personal',1);`);
	const objects = new Map(), provider = [];
	const env = { DB, BUCKET: {
		get: async key => objects.has(key) ? { body: new Response(objects.get(key)).body, arrayBuffer: async () => objects.get(key).slice(0) } : null,
		head: async key => objects.has(key) ? { size: objects.get(key).byteLength } : null,
		put: async (key, value) => { objects.set(key, value instanceof Blob ? await value.arrayBuffer() : value); },
		delete: async keys => { for (const key of [keys].flat()) objects.delete(key); },
		list: async () => ({ objects: [], truncated: false }),
	} };
	globalThis.__mailflareNodeEnv = env;
	globalThis.__appSendUser = { id: 'owner', role: 'user', email: 'owner@example.test' };
	globalThis.__appSendProvider = provider;
	t.after(() => { delete globalThis.__mailflareNodeEnv; delete globalThis.__appSendUser; delete globalThis.__appSendProvider; });
	return { DB, provider, row: (sql, ...args) => DB.db.prepare(sql).get(...args) };
}

// The app writes JSON with JSONSerialization, which puts every "/" as "\/". Base64 of a file can be all
// slashes (bytes of 0xFF, a white area of a scan), so the request can be twice what JSON.stringify makes.
// Apart from key order these are APIClient's bytes; URLSession sends their length as Content-Length.
const appJson = body => JSON.stringify(body).replaceAll('/', '\\/');
const post = (path, body) => {
	const json = appJson(body);
	return new Request(`https://mailflare.test${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(json)), 'X-Mailflare-Session': 'dev_synthetic' }, body: json });
};
// APIClient.fields(_:) for the draft, then send(_:draftId:attachments:) on top of it.
const fields = { mailboxId: 'box', from: 'owner@example.test', to: 'maya@partner.test', cc: '', bcc: '', subject: 'Unterlagen', html: '<p>Anbei.</p>', text: 'Anbei.' };
const pdf = new TextEncoder().encode('%PDF-1.4 synthetic attachment');
const sendBody = draftId => ({ ...fields, to: ['maya@partner.test'], cc: undefined, bcc: undefined, draftId,
	attachments: [{ filename: 'Unterlagen.pdf', type: 'application/pdf', contentBase64: Buffer.from(pdf).toString('base64') }] });

test('a message with an attachment written in the app is delivered with the file, once', async t => {
	const f = await fixture(t);
	const created = await app.createDraft(post('/api/drafts', { ...fields, requestId: 'c0ffee00-0000-4000-8000-000000000001' }));
	assert.equal(created.status, 200, JSON.stringify(await created.clone().json()));
	const draftId = (await created.json()).draft.id;

	const sent = await app.sendRoute(post('/api/send', sendBody(draftId)));
	assert.equal(sent.status, 200, JSON.stringify(await sent.clone().json()));
	assert.equal(f.provider.length, 1);
	const [file] = f.provider[0].attachments;
	assert.deepEqual([file.filename, file.type], ['Unterlagen.pdf', 'application/pdf']);
	assert.deepEqual(new Uint8Array(file.content), pdf, 'the provider gets the bytes the app read from the file');
	const { messageId } = await sent.json();
	assert.equal(f.row('SELECT status FROM messages WHERE id=?', messageId).status, 'sent');
	assert.deepEqual({ ...f.row('SELECT filename, size FROM message_attachments WHERE message_id=?', messageId) }, { filename: 'Unterlagen.pdf', size: pdf.byteLength }, 'Sent shows the file');

	// The answer was lost and the app tries again: the draft went with the send, so nothing goes twice.
	const retry = await app.sendRoute(post('/api/send', sendBody(draftId)));
	assert.equal(retry.status, 404);
	assert.equal(f.provider.length, 1);
});

test('a request reads the same however the network splits it, with slashes escaped or not', async t => {
	const f = await fixture(t);
	// Escaped slashes and backslashes next to each other, in the subject and in a file's base64.
	const subject = 'Rechnung 3/4 \\/ C:\\Ablage\\ "neu" \u00e9/';
	const file = Uint8Array.from({ length: 3000 }, (_, index) => [0xff, 0xff, 0xff, 0xfb, 0xef, 0xbe, 0x00][index % 7]);
	// The app escapes every "/"; other JSON clients write "\\/" for a backslash and a slash.
	for (const [index, encode] of [appJson, JSON.stringify].entries()) {
		const draftId = (await (await app.createDraft(post('/api/drafts', { ...fields, requestId: `c0ffee00-0000-4000-8000-00000000001${index}` }))).json()).draft.id;
		const json = Buffer.from(encode({ ...sendBody(draftId), subject, attachments: [{ filename: 'Scan.bin', type: 'application/octet-stream', contentBase64: Buffer.from(file).toString('base64') }] }));
		// Pieces of 1 to 7 bytes, so every kind of escape is cut at every place somewhere.
		const pieces = [];
		for (let start = 0, size = 1; start < json.length; start += size, size = size % 7 + 1) pieces.push(Uint8Array.from(json.subarray(start, start + size)));
		const body = new ReadableStream({ pull(controller) { const piece = pieces.shift(); if (piece) controller.enqueue(piece); else controller.close(); } });
		const sent = await app.sendRoute(new Request('https://mailflare.test/api/send', { method: 'POST', duplex: 'half', body,
			headers: { 'Content-Type': 'application/json', 'Content-Length': String(json.length), 'X-Mailflare-Session': 'dev_synthetic' } }));
		assert.equal(sent.status, 200, JSON.stringify(await sent.clone().json()));
		assert.equal(f.provider[index].subject, subject, encode.name);
		assert.deepEqual(new Uint8Array(f.provider[index].attachments[0].content), file, encode.name);
	}
});

test('a file the server cannot read is refused as a bad request, nothing goes out and the draft stays', async t => {
	const f = await fixture(t);
	const draftId = (await (await app.createDraft(post('/api/drafts', { ...fields, requestId: 'c0ffee00-0000-4000-8000-000000000002' }))).json()).draft.id;
	for (const contentBase64 of [undefined, '%%%', ' \r\n ']) {
		const attachments = [{ filename: 'Unterlagen.pdf', type: 'application/pdf', contentBase64 }];
		const sent = await app.sendRoute(post('/api/send', { ...sendBody(draftId), attachments }));
		assert.equal(sent.status, 400, JSON.stringify(attachments));
	}
	assert.equal(f.provider.length, 0);
	assert.equal(f.row('SELECT status FROM messages WHERE id=?', draftId).status, 'draft');
});

test('files up to the 25 MB total arrive whatever they contain, and more is refused by that limit', async t => {
	const f = await fixture(t);
	// The app takes up to ten files of 10 MB each. Bytes of 0xFF are the worst case: their base64 is all
	// slashes, so the app's request is 2.7 times the size of the files.
	const files = (...sizes) => sizes.map((bytes, index) => ({ filename: `Scan-${index}.pdf`, type: 'application/pdf', contentBase64: Buffer.alloc(bytes, 0xff).toString('base64') }));
	const draft = async requestId => (await (await app.createDraft(post('/api/drafts', { ...fields, requestId }))).json()).draft.id;
	const within = await app.sendRoute(post('/api/send', { ...sendBody(await draft('c0ffee00-0000-4000-8000-000000000003')), attachments: files(10_000_000, 10_000_000, 5_000_000) }));
	assert.equal(within.status, 200, JSON.stringify(await within.clone().json()));
	assert.deepEqual(f.provider[0].attachments.map(file => file.content.byteLength), [10_000_000, 10_000_000, 5_000_000]);
	assert.ok(f.provider[0].attachments.every(file => new Uint8Array(file.content).every(byte => byte === 0xff)), 'the provider gets the bytes of the files');
	const beyond = await app.sendRoute(post('/api/send', { ...sendBody(await draft('c0ffee00-0000-4000-8000-000000000004')), attachments: files(9_000_000, 9_000_000, 9_000_000) }));
	assert.equal(beyond.status, 400);
	assert.match((await beyond.json()).error, /25 MB total limit/, 'the app can tell the user which limit the message passed');
	assert.equal(f.provider.length, 1);
});

test('a request larger than the server holds is refused as too large before it is read whole', async t => {
	const f = await fixture(t);
	const draftId = (await (await app.createDraft(post('/api/drafts', { ...fields, requestId: 'c0ffee00-0000-4000-8000-000000000005' }))).json()).draft.id;
	// Four files of 10 MB without a slash in their base64: 53 MB of JSON, more than the 40 MiB the server reads.
	const attachments = Array.from({ length: 4 }, (_, index) => ({ filename: `Scan-${index}.pdf`, type: 'application/pdf', contentBase64: Buffer.alloc(10_000_000, index + 1).toString('base64') }));
	const sent = await app.sendRoute(post('/api/send', { ...sendBody(draftId), attachments }));
	assert.equal(sent.status, 413);
	assert.equal(f.provider.length, 0);
});
