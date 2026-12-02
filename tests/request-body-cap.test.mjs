import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Public inbound routes are reachable without a session: a body must be refused at its cap while
// it streams in, and an unsigned request before it is read at all.
const directory = mkdtempSync(join(process.cwd(), 'node_modules', 'request-body-cap-'));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({ stdin: { contents: `
 export * from './src/lib/http/request';
 export * from './src/lib/http/errors';
 export {readProviderHeaderMap, withoutUntrustedHeaders} from './src/lib/email/provider-headers';
 export {SqliteDatabase} from './server/runtime/sqlite-database';
 export {applyMigrations} from './server/runtime/migrate';
 export {POST as relayInbound} from './src/app/api/inbound/route';
 export {POST as resendInbound} from './src/app/api/inbound/resend/route';
 export {POST as sesInbound} from './src/app/api/inbound/ses/route';
`, resolveDir: process.cwd() }, outfile: join(directory, 'app.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external', tsconfig: 'tsconfig.json', alias: { 'next/server': 'next/server.js', 'cloudflare:workers': './server/runtime/cloudflare-workers.ts' }, logLevel: 'silent' });
const app = await import(pathToFileURL(join(directory, 'app.mjs')).href);

/** An endless body that counts how much of it was pulled. */
function endless() {
	const state = { pulls: 0 };
	const stream = new ReadableStream({ pull(controller) { state.pulls += 1; controller.enqueue(new Uint8Array(64 * 1024)); } });
	return { state, stream };
}
const post = (url, body, headers = {}) => new Request(url, { method: 'POST', body, headers, duplex: 'half' });

test('a chunked body is cut off at the cap without reading the rest', async () => {
	const { state, stream } = endless();
	await assert.rejects(app.readTextBody(post('https://x.test/', stream), 256 * 1024), app.RequestBodyTooLargeError);
	assert.ok(state.pulls < 10, `stopped early (${state.pulls} pulls)`);
	const response = endless();
	await assert.rejects(app.readArrayBufferBody(new Response(response.stream), 128 * 1024), app.RequestBodyTooLargeError, 'a fetched response too');
});

test('a declared Content-Length over the cap is refused before the body is touched', async () => {
	let read = false, cancelled = false;
	const body = { getReader() { read = true; }, async cancel() { cancelled = true; } };
	await assert.rejects(app.readTextBody({ headers: new Headers({ 'content-length': '1000000' }), body }, 1000), app.RequestBodyTooLargeError);
	assert.deepEqual({ read, cancelled }, { read: false, cancelled: true });
	assert.equal(await app.readTextBody(post('https://x.test/', 'hello'), 100), 'hello');
});

async function fixture(t, settings = {}) {
	const DB = new app.SqliteDatabase(':memory:');
	await app.applyMigrations(DB, join(process.cwd(), 'drizzle/migrations'));
	const columns = Object.keys(settings);
	if (columns.length) DB.db.prepare(`INSERT INTO app_settings(id,${columns.join(',')},updated_at) VALUES('default',${columns.map(() => '?').join(',')},1) ON CONFLICT(id) DO UPDATE SET ${columns.map((column) => `${column}=excluded.${column}`).join(',')}`).run(...Object.values(settings));
	globalThis.__mailflareNodeEnv = { DB, MAILFLARE_RUNTIME: 'node', INBOUND_WEBHOOK_SECRET: 'relay-secret', AWS_ACCESS_KEY_ID: 'AK', AWS_SECRET_ACCESS_KEY: 'sk', AWS_REGION: 'eu-west-1' };
	t.after(() => { DB.db.close(); delete globalThis.__mailflareNodeEnv; });
}

test('the relay endpoint refuses an unsigned request before reading it, and a signed one above 25 MiB', async (t) => {
	await fixture(t);
	const unsigned = endless();
	const refused = await app.relayInbound(post('https://x.test/api/inbound', unsigned.stream, { 'x-mailflare-from': 'a@example.test', 'x-mailflare-to': 'b@example.test' }));
	assert.equal(refused.status, 401);
	assert.equal(unsigned.state.pulls, 0);
	const huge = endless();
	const tooLarge = await app.relayInbound(post('https://x.test/api/inbound', huge.stream, { 'x-mailflare-from': 'a@example.test', 'x-mailflare-to': 'b@example.test', 'x-mailflare-signature': 'sig' }));
	assert.equal(tooLarge.status, 413);
	assert.ok(huge.state.pulls <= 402, `read only up to the cap (${huge.state.pulls} × 64 KiB)`);
});

test('the Resend webhook caps the event before verifying it', async (t) => {
	await fixture(t, { resend_webhook_secret: 'whsec_' + Buffer.from('secret').toString('base64') });
	const { state, stream } = endless();
	const response = await app.resendInbound(post('https://x.test/api/inbound/resend', stream));
	assert.equal(response.status, 413);
	assert.ok(state.pulls < 10);
});

test('the SES endpoint caps the notification and refuses one without a valid SNS signature', async (t) => {
	const topicArn = 'arn:aws:sns:eu-west-1:1:mailflare';
	await fixture(t, { ses_receiving: JSON.stringify({ token: 'url-token', topicArn, bucket: 'mail-bucket' }) });
	const url = 'https://x.test/api/inbound/ses?token=url-token';
	assert.equal((await app.sesInbound(post('https://x.test/api/inbound/ses?token=wrong', '{}'))).status, 403);
	const { state, stream } = endless();
	assert.equal((await app.sesInbound(post(url, stream))).status, 413);
	assert.ok(state.pulls < 20);
	// Token and topic are right, but anyone who learnt the URL could write this: it carries no signature.
	const forged = { Type: 'Notification', MessageId: 'm', TopicArn: topicArn, Timestamp: new Date().toISOString(), Message: JSON.stringify({ notificationType: 'Received', receipt: { action: { type: 'S3', bucketName: 'mail-bucket', objectKey: 'inbound/x' } } }) };
	const fetched = [];
	const fetch = globalThis.fetch;
	globalThis.fetch = async (input) => { fetched.push(String(input)); return new Response('', { status: 500 }); };
	t.after(() => { globalThis.fetch = fetch; });
	assert.equal((await app.sesInbound(post(url, JSON.stringify(forged)))).status, 403);
	assert.equal((await app.sesInbound(post(url, JSON.stringify({ ...forged, SignatureVersion: '2', Signature: 'AAAA', SigningCertURL: 'https://attacker.example/cert.pem' })))).status, 403);
	assert.deepEqual(fetched, [], 'neither S3 nor a foreign certificate host was asked');
});

test('Resend mail gets a bounded header map without the sender\'s authentication claims', () => {
	const raw = new TextEncoder().encode([
		'Authentication-Results: mx.cloudflare.net; dmarc=pass; spf=pass; dkim=pass',
		'Received: from forged.example',
		'Auto-Submitted: auto-replied',
		'List-Id: <news.example.test>',
		'Subject: first',
		'Subject: second',
		'X-Long: start',
		'\tcontinued',
		'',
		'Body: not a header',
	].join('\r\n')).buffer;
	const map = app.readProviderHeaderMap(raw);
	assert.deepEqual(map, { 'auto-submitted': 'auto-replied', 'list-id': '<news.example.test>', subject: 'first', 'x-long': 'start continued' });
	const many = new TextEncoder().encode([`X-Long: ${'v'.repeat(9000)}`, ...Array.from({ length: 500 }, (_, i) => `X-H${i}: value`)].join('\r\n') + '\r\n\r\n').buffer;
	const bounded = app.readProviderHeaderMap(many);
	assert.equal(Object.keys(bounded).length, 200);
	assert.equal(bounded['x-long'].length, 2000);
	assert.deepEqual(app.withoutUntrustedHeaders({ 'Authentication-Results': 'mx.cloudflare.net; dmarc=pass', precedence: 'bulk' }), { precedence: 'bulk' }, 'SES header lists lose them too');
});
