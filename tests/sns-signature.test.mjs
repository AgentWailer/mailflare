import assert from 'node:assert/strict';
import { createSign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const directory = mkdtempSync(join(process.cwd(), 'node_modules', 'sns-signature-'));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({ stdin: { contents: `
 export {verifySnsSignature, isValidSigningCertUrl} from './src/lib/aws/sns-signature';
 export {SqliteDatabase} from './server/runtime/sqlite-database';
 export {applyMigrations} from './server/runtime/migrate';
 export {POST as sesInbound} from './src/app/api/inbound/ses/route';
`, resolveDir: process.cwd() }, outfile: join(directory, 'app.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external', tsconfig: 'tsconfig.json', alias: { 'next/server': 'next/server.js', 'cloudflare:workers': './server/runtime/cloudflare-workers.ts' }, logLevel: 'silent' });
const app = await import(pathToFileURL(join(directory, 'app.mjs')).href);

execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'), '-subj', '/CN=sns.test', '-days', '2'], { stdio: 'ignore' });
const keyPem = readFileSync(join(directory, 'key.pem'), 'utf8');
const certPem = readFileSync(join(directory, 'cert.pem'), 'utf8');
const der = Buffer.from(certPem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''), 'base64');
const loadCertificate = async () => der.buffer.slice(der.byteOffset, der.byteOffset + der.byteLength);

const topicArn = 'arn:aws:sns:eu-west-1:1:mailflare';
const base = { Type: 'Notification', MessageId: 'm-1', TopicArn: topicArn, Message: '{}', Timestamp: new Date().toISOString(), SignatureVersion: '2', SigningCertURL: 'https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-1.pem' };
function sign(envelope, algorithm = 'RSA-SHA256') {
	const signer = createSign(algorithm);
	signer.update(['Message', 'MessageId', 'Timestamp', 'TopicArn', 'Type'].map((key) => `${key}\n${envelope[key]}\n`).join(''));
	return { ...envelope, Signature: signer.sign(keyPem, 'base64') };
}

test('a correctly signed notification passes, any change to it does not', async () => {
	const envelope = sign(base);
	assert.equal(await app.verifySnsSignature(envelope, { loadCertificate }), true);
	assert.equal(await app.verifySnsSignature({ ...envelope, Message: '{"x":1}' }, { loadCertificate }), false);
	assert.equal(await app.verifySnsSignature({ ...envelope, TopicArn: 'arn:other' }, { loadCertificate }), false);
	const v1 = sign({ ...base, SignatureVersion: '1' }, 'RSA-SHA1');
	assert.equal(await app.verifySnsSignature(v1, { loadCertificate }), true, 'SignatureVersion 1 (SHA-1)');
});

test('stale timestamps, missing signatures and foreign certificate URLs are refused', async () => {
	const old = sign({ ...base, Timestamp: new Date(Date.now() - 3 * 86_400_000).toISOString() });
	assert.equal(await app.verifySnsSignature(old, { loadCertificate }), false);
	assert.equal(await app.verifySnsSignature(base, { loadCertificate }), false);
	for (const url of ['http://sns.us-east-1.amazonaws.com/c.pem', 'https://evil.example/c.pem', 'https://sns.us-east-1.amazonaws.com.evil.example/c.pem', 'https://sns.us-east-1.amazonaws.com:8443/c.pem', 'https://sns.us-east-1.amazonaws.com/c.txt']) {
		assert.equal(app.isValidSigningCertUrl(url), false, url);
	}
	assert.equal(app.isValidSigningCertUrl('https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-abc.pem'), true);
});

test('a signed notification whose object is already gone is a replay and delivers nothing', async (t) => {
	const DB = new app.SqliteDatabase(':memory:');
	await app.applyMigrations(DB, join(process.cwd(), 'drizzle/migrations'));
	DB.db.prepare("INSERT INTO app_settings(id,ses_receiving,updated_at) VALUES('default',?,1) ON CONFLICT(id) DO UPDATE SET ses_receiving=excluded.ses_receiving").run(JSON.stringify({ token: 'url-token', topicArn, bucket: 'mail-bucket' }));
	globalThis.__mailflareNodeEnv = { DB, MAILFLARE_RUNTIME: 'node', AWS_ACCESS_KEY_ID: 'AK', AWS_SECRET_ACCESS_KEY: 'sk', AWS_REGION: 'eu-west-1' };
	const requests = [];
	const fetch = globalThis.fetch;
	globalThis.fetch = async (input) => {
		const url = new URL(String(input instanceof Request ? input.url : input));
		requests.push(url.hostname);
		if (url.hostname === 'sns.eu-west-1.amazonaws.com') return new Response(certPem);
		return new Response('<Error><Code>NoSuchKey</Code><Message>gone</Message></Error>', { status: 404 });
	};
	t.after(() => { globalThis.fetch = fetch; DB.db.close(); delete globalThis.__mailflareNodeEnv; });
	const message = JSON.stringify({ notificationType: 'Received', mail: { source: 'a@example.test', destination: ['b@example.test'] }, receipt: { recipients: ['b@example.test'], action: { type: 'S3', bucketName: 'mail-bucket', objectKey: 'inbound/abc' } } });
	const envelope = sign({ ...base, MessageId: 'm-2', Message: message });
	const response = await app.sesInbound(new Request('https://x.test/api/inbound/ses?token=url-token', { method: 'POST', body: JSON.stringify(envelope) }));
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { ignored: 'Already processed' });
	assert.deepEqual(requests, ['sns.eu-west-1.amazonaws.com', 'mail-bucket.s3.eu-west-1.amazonaws.com']);
});
