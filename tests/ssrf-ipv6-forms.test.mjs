import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const directory = mkdtempSync(join(process.cwd(), 'node_modules', 'public-url-'));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({ stdin: { contents: `
 export * from './src/lib/security/public-url';
 export {webhookSchema} from './src/lib/validators';
 export {dispatchWebhooks} from './src/lib/email/webhooks';
 export {SqliteDatabase} from './server/runtime/sqlite-database';
 export {applyMigrations} from './server/runtime/migrate';
`, resolveDir: process.cwd() }, outfile: join(directory, 'app.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external', tsconfig: 'tsconfig.json', alias: { 'next/server': 'next/server.js', 'cloudflare:workers': './server/runtime/cloudflare-workers.ts' }, logLevel: 'silent' });
const app = await import(pathToFileURL(join(directory, 'app.mjs')).href);

test('private and reserved IPv6 spellings are not public', () => {
	for (const address of [
		'::', '::1', '0:0:0:0:0:0:0:1', '0000:0000:0000:0000:0000:0000:0000:0001', '[::1]',
		'::ffff:127.0.0.1', '::ffff:7f00:1', '::FFFF:7F00:1', '0:0:0:0:0:ffff:7f00:1', '::ffff:a9fe:a9fe', '::ffff:a00:1', '::ffff:c0a8:101', '::ffff:ac10:1',
		'::7f00:1', '::a00:1', '::127.0.0.1',
		'64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '64:ff9b::10.0.0.1', '64:ff9b:1::1',
		'2002:7f00:1::', '2002:a9fe:a9fe::1', '2002:c0a8:101::',
		'fc00::1', 'fd00::1', 'fe80::1', 'fe80::1%eth0', 'fec0::1', 'feff::1', 'ff02::1',
		'::ffff:0:0:1', 'not-an-ip', '1:2:3:4:5:6:7:8:9', '1::2::3',
		'127.0.0.1', '10.1.2.3', '100.64.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '0.0.0.0', '224.0.0.1', '198.18.0.1',
	]) {
		assert.equal(app.isPublicAddress(address), false, address);
	}
});

test('public addresses are public in every spelling', () => {
	for (const address of ['93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860:0:0:0:0:8888', '2a00:1450:4001:81b::200e', '::ffff:5db8:d822', '::ffff:93.184.216.34', '64:ff9b::5db8:d822', '2002:5db8:d822::1']) {
		assert.equal(app.isPublicAddress(address), true, address);
	}
});

test('a URL the server calls must be https on a public name', () => {
	for (const url of [
		'http://hooks.example.com/x', 'https://user:pass@hooks.example.com/x', 'https://127.0.0.1/x', 'https://2130706433/x', 'https://0x7f.1/x', 'https://[::1]/x',
		'https://127.0.0.1.nip.io/x', 'https://10-0-0-1.sslip.io/x', 'https://app.localtest.me/x', 'https://localhost/x', 'https://localhost./x', 'https://router.lan/x',
		'https://metadata.google.internal/x', 'https://intranet/x', 'https://printer.local/x', 'ftp://hooks.example.com/x', 'not a url',
	]) {
		assert.equal(app.isPublicHttpsUrl(url), false, url);
	}
	for (const url of ['https://hooks.example.com/x', 'https://hooks.example.com:8443/x?a=1', 'https://n8n.example.org/webhook/abc']) assert.equal(app.isPublicHttpsUrl(url), true, url);
	assert.equal(app.webhookSchema.safeParse({ url: 'http://192.168.1.10/hook', events: ['message.inbound'] }).success, false, 'refused when a webhook is saved');
	assert.equal(app.webhookSchema.safeParse({ url: 'https://hooks.example.com/x', events: ['message.inbound'] }).success, true);
});

test('the self-hosted runtime resolves a webhook host and refuses one that points inside', async (t) => {
	const answers = { 'inside.example.com': { A: [{ type: 5, data: 'cdn.example.net.' }, { type: 1, data: '10.0.0.5' }], AAAA: [] }, 'public.example.com': { A: [{ type: 1, data: '93.184.216.34' }], AAAA: [{ type: 28, data: '::ffff:7f00:1' }] }, 'fine.example.com': { A: [{ type: 1, data: '93.184.216.34' }], AAAA: [{ type: 28, data: '2606:4700::1' }] } };
	const fetch = globalThis.fetch;
	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		return Response.json({ Status: 0, Answer: answers[url.searchParams.get('name')]?.[url.searchParams.get('type')] ?? [] });
	};
	t.after(() => { globalThis.fetch = fetch; });
	await assert.rejects(app.assertResolvesPublic('inside.example.com'));
	await assert.rejects(app.assertResolvesPublic('public.example.com'), 'one private AAAA is enough');
	await assert.rejects(app.assertResolvesPublic('nothing.example.com'), 'a name without addresses');
	await app.assertResolvesPublic('fine.example.com');
});

test('a webhook stored before the check existed is not called', async (t) => {
	const DB = new app.SqliteDatabase(':memory:');
	await app.applyMigrations(DB, join(process.cwd(), 'drizzle/migrations'));
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,created_at) VALUES('owner','owner@example.test','hash','Owner',1);
	INSERT INTO webhooks(id,user_id,url,secret,events,enabled,max_attempts,created_at) VALUES('wh','owner','http://169.254.169.254/latest/meta-data','s','["message.inbound"]',1,1,1);`);
	const called = [];
	const fetch = globalThis.fetch;
	globalThis.fetch = async (input) => { called.push(String(input)); return new Response('ok'); };
	t.after(() => { globalThis.fetch = fetch; DB.db.close(); });
	await app.dispatchWebhooks({ DB, OUTBOUND_QUEUE: { send: async () => {} } }, 'owner', 'message.inbound', { id: 'm1' });
	assert.deepEqual(called, []);
	const delivery = DB.db.prepare('SELECT status, error FROM webhook_deliveries').get();
	assert.equal(delivery.status, 'exhausted');
	assert.match(delivery.error, /https/);
});
