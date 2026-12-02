import assert from 'node:assert/strict';
import test, {after} from 'node:test';
import {build} from 'esbuild';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import bcrypt from 'bcryptjs';

// Second-factor limits, single-use TOTP codes, SHA-256 API keys and the credentials a
// password change ends, against the real migrations on in-memory SQLite.
const dir = mkdtempSync(join(process.cwd(), 'node_modules', 'mailflare-auth-hardening-test-'));
after(() => rmSync(dir, {recursive: true, force: true}));
writeFileSync(join(dir, 'headers.mjs'), 'export async function cookies(){return {get:()=>undefined};}');
await build({stdin: {contents: `
 export {SqliteDatabase} from './server/runtime/sqlite-database';
 export {applyMigrations} from './server/runtime/migrate';
 export {createSession, createDeviceSession, getUserFromSession, hashSessionToken} from './src/lib/auth/session';
 export {hashPassword} from './src/lib/auth/password';
 export {generateTotpSecret, totp} from './src/lib/auth/totp';
 export {issueRecoveryCodes} from './src/lib/auth/recovery-codes';
 export {generateApiKey, hashApiKey} from './src/lib/api-keys';
 export {authenticateApiKeyValue} from './src/lib/api/key-auth';
 export {getMcpAuthentication} from './src/lib/mcp/auth';
 export {completePasswordReset} from './src/lib/auth/password-reset';
 export {allowLoginAttempt} from './src/lib/auth/rate-limit';
 export {clientRateLimitKey} from './src/lib/auth/rate-limit-utils';
 export {exportDatabaseRecords, restoreDatabaseRecords} from './src/lib/backups/export';
 export {POST as login} from './src/app/api/auth/login/route';
 export {POST as webMfa} from './src/app/api/auth/mfa/verify/route';
 export {POST as appLogin} from './src/app/api/app/login/route';
 export {POST as appMfa} from './src/app/api/app/login/mfa/route';
 export {POST as disableMfa} from './src/app/api/settings/mfa/disable/route';
 export {POST as recoveryCodes} from './src/app/api/settings/mfa/recovery-codes/route';
 export {PATCH as changePassword} from './src/app/api/settings/password/route';
 export {POST as createKey} from './src/app/api/api-keys/route';
 export {POST as createMcpKey} from './src/app/api/agent/mcp-keys/route';
`, resolveDir: process.cwd()}, outfile: join(dir, 'app.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external', tsconfig: 'tsconfig.json', alias: {'next/headers': join(dir, 'headers.mjs'), 'next/server': 'next/server.js', 'cloudflare:workers': './server/runtime/cloudflare-workers.ts'}, logLevel: 'silent'});
const app = await import(pathToFileURL(join(dir, 'app.mjs')).href);

const PASSWORD = 'correct horse';
const STEP_MS = 30_000;

async function fixture(t, {mfa = true, extraEnv = {}} = {}) {
	const DB = new app.SqliteDatabase(':memory:');
	await app.applyMigrations(DB, join(process.cwd(), 'drizzle/migrations'));
	DB.db.exec('PRAGMA foreign_keys=ON');
	const env = {DB, MAILFLARE_RUNTIME: 'node', ...extraEnv};
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { DB.db.close(); delete globalThis.__mailflareNodeEnv; });
	const secret = app.generateTotpSecret();
	DB.db.prepare("INSERT INTO users(id,email,password_hash,name,role,is_primary_admin,created_at) VALUES ('owner','owner@example.test',?,'Owner','admin',1,1)").run(app.hashPassword(PASSWORD));
	DB.db.exec("INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES('domain','owner','example.test','zone','active',1)");
	DB.db.exec("INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES('box','owner','domain','owner','personal',1)");
	if (mfa) DB.db.prepare("UPDATE users SET totp_secret=?, totp_enabled=1 WHERE id='owner'").run(secret);
	const call = (handler, body, {method = 'POST', headers = {}, path = '/api/test'} = {}) => handler(new Request(`https://mailflare.test${path}`, {method, headers: {'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7', ...headers}, body: JSON.stringify(body)}));
	/** A code for the step `offset` steps from now; the current step and its neighbours are accepted. */
	const code = (offset = 0) => app.totp(secret, Date.now() + offset * STEP_MS);
	const challenge = async () => {
		const data = await (await call(app.login, {email: 'owner@example.test', password: PASSWORD})).json();
		assert.equal(data.mfaRequired, true);
		return data.challengeToken;
	};
	const count = (sql) => DB.db.prepare(sql).get().n;
	return {DB, env, secret, call, code, challenge, count};
}

test('a login challenge is burnt after five wrong codes', async (t) => {
	const f = await fixture(t);
	const token = await f.challenge();
	for (let attempt = 1; attempt <= 4; attempt++) {
		const wrong = await f.call(app.webMfa, {challengeToken: token, code: '000000'});
		assert.equal(wrong.status, 401);
		assert.equal((await wrong.json()).error, 'That code did not match');
	}
	const fifth = await f.call(app.webMfa, {challengeToken: token, code: '000000'});
	assert.equal(fifth.status, 401);
	assert.match((await fifth.json()).error, /Start the sign-in again/);
	assert.equal(f.count('SELECT count(*) n FROM login_challenges'), 0);
	// The right code no longer helps: the password has to be given again.
	f.DB.db.exec('UPDATE users SET mfa_failed_attempts=0');
	const late = await f.call(app.webMfa, {challengeToken: token, code: await f.code()});
	assert.equal(late.status, 401);
	assert.match((await late.json()).error, /expired/);
	assert.equal(f.count('SELECT count(*) n FROM sessions'), 0);
	const fresh = await f.call(app.webMfa, {challengeToken: await f.challenge(), code: await f.code()});
	assert.equal(fresh.status, 200);
});

test('wrong codes count per account across challenges, the web and the app, and lock it for the window', async (t) => {
	const f = await fixture(t);
	const web = await f.challenge();
	for (let i = 0; i < 3; i++) assert.equal((await f.call(app.webMfa, {challengeToken: web, code: '111111'})).status, 401);
	const appStart = await (await f.call(app.appLogin, {email: 'owner@example.test', password: PASSWORD, deviceName: 'iPhone'})).json();
	for (let i = 0; i < 2; i++) assert.equal((await f.call(app.appMfa, {challengeToken: appStart.challengeToken, code: '222222', deviceName: 'iPhone'}, {headers: {'cf-connecting-ip': '198.51.100.9'}})).status, 401);
	const locked = await f.call(app.webMfa, {challengeToken: await f.challenge(), code: await f.code()});
	assert.equal(locked.status, 429, 'even the right code waits once five wrong ones were entered');
	const retryAfter = Number(locked.headers.get('Retry-After'));
	assert.ok(retryAfter > 800 && retryAfter <= 900, `Retry-After ${retryAfter}`);
	assert.match((await locked.json()).error, /Too many wrong codes/);
	assert.equal(f.count('SELECT count(*) n FROM sessions'), 0);

	// Once the window is over the account may try again.
	f.DB.db.prepare('UPDATE users SET mfa_failure_window_started_at=?').run(Math.floor((Date.now() - 16 * 60_000) / 1000));
	const later = await f.call(app.webMfa, {challengeToken: await f.challenge(), code: await f.code()});
	assert.equal(later.status, 200);
});

test('parallel guesses cannot exceed the allowance and a right code gives its attempt back', async (t) => {
	const f = await fixture(t);
	const tokens = await Promise.all(Array.from({length: 4}, () => f.challenge()));
	const answers = await Promise.all(Array.from({length: 12}, (_, index) => f.call(app.webMfa, {challengeToken: tokens[index % 4], code: String(100000 + index)})));
	const checked = answers.filter((response) => response.status === 401).length;
	assert.equal(checked, 5, 'five codes were checked, the rest refused before any check');
	assert.equal(answers.filter((response) => response.status === 429).length, 7);

	const g = await fixture(t);
	for (let i = 0; i < 4; i++) assert.equal((await g.call(app.webMfa, {challengeToken: await g.challenge(), code: '000000'})).status, 401);
	assert.equal((await g.call(app.webMfa, {challengeToken: await g.challenge(), code: await g.code()})).status, 200);
	assert.equal(g.DB.db.prepare('SELECT mfa_failed_attempts n FROM users').get().n, 4);
	assert.equal((await g.call(app.webMfa, {challengeToken: await g.challenge(), code: '000000'})).status, 401);
	assert.equal((await g.call(app.webMfa, {challengeToken: await g.challenge(), code: '000000'})).status, 429);
});

test('a TOTP code is accepted once, on the web, in the app and for settings', async (t) => {
	const f = await fixture(t);
	const used = await f.code();
	assert.equal((await f.call(app.webMfa, {challengeToken: await f.challenge(), code: used})).status, 200);

	const appStart = await (await f.call(app.appLogin, {email: 'owner@example.test', password: PASSWORD, deviceName: 'iPhone'})).json();
	const replayed = await f.call(app.appMfa, {challengeToken: appStart.challengeToken, code: used, deviceName: 'iPhone'});
	assert.equal(replayed.status, 401);
	assert.match((await replayed.json()).error, /already used/);
	assert.equal((await f.call(app.webMfa, {challengeToken: await f.challenge(), code: used})).status, 401);

	const session = await app.createSession(f.env, 'owner');
	const headers = {'X-Mailflare-Session': session};
	assert.equal((await f.call(app.recoveryCodes, {password: PASSWORD, code: used}, {headers})).status, 400);
	assert.equal((await f.call(app.disableMfa, {password: PASSWORD, code: used}, {headers})).status, 400);
	assert.equal(f.DB.db.prepare('SELECT totp_enabled n FROM users').get().n, 1);

	// The next step's code works once, then is spent as well.
	const next = await f.code(1);
	const codes = await f.call(app.recoveryCodes, {password: PASSWORD, code: next}, {headers});
	assert.equal(codes.status, 200);
	assert.equal((await codes.json()).recoveryCodes.length, 8);
	assert.equal((await f.call(app.appMfa, {challengeToken: appStart.challengeToken, code: next, deviceName: 'iPhone'})).status, 401);

	// Two requests with the same fresh code at once: exactly one signs in.
	f.DB.db.exec('UPDATE users SET totp_last_step=NULL, mfa_failed_attempts=0');
	const same = await f.code();
	const racing = await Promise.all([f.challenge(), f.challenge()].map(async (token) => f.call(app.webMfa, {challengeToken: await token, code: same})));
	assert.deepEqual(racing.map((response) => response.status).sort(), [200, 401]);
});

test('a recovery code works once', async (t) => {
	const f = await fixture(t);
	const [recovery] = await app.issueRecoveryCodes(f.env, 'owner');
	const tokens = [await f.challenge(), await f.challenge()];
	const both = await Promise.all(tokens.map((token) => f.call(app.webMfa, {challengeToken: token, code: recovery})));
	assert.deepEqual(both.map((response) => response.status).sort(), [200, 401]);
});

test('API keys are verified with SHA-256 and a bcrypt key is upgraded in place on its first use', async (t) => {
	const f = await fixture(t, {mfa: false});
	// A key issued before this change: only its bcrypt hash is stored.
	const legacyKey = 'ep_legacyKeyValue12345678';
	const legacyHash = bcrypt.hashSync(legacyKey, 10);
	f.DB.db.prepare("INSERT INTO api_keys(id,user_id,name,prefix,key_hash,scopes,created_at) VALUES('legacy','owner','JMAP',?,?,'[\"jmap\"]',1)").run(legacyKey.slice(0, 12), legacyHash);
	assert.equal((await app.authenticateApiKeyValue(f.env, legacyKey)).userId, 'owner');
	const row = f.DB.db.prepare("SELECT key_hash, key_sha256 FROM api_keys WHERE id='legacy'").get();
	assert.equal(row.key_sha256, await app.hashApiKey(legacyKey));
	assert.equal(row.key_hash, legacyHash, 'the bcrypt hash stays so an older release still accepts the key');
	assert.equal((await app.authenticateApiKeyValue(f.env, legacyKey)).userId, 'owner');
	assert.equal(await app.authenticateApiKeyValue(f.env, legacyKey.slice(0, -1) + '9'), null);
	assert.equal(await app.authenticateApiKeyValue(f.env, 'ep_' + 'x'.repeat(300)), null);

	// A new key is stored with both hashes and found by its SHA-256.
	const issued = await app.generateApiKey();
	assert.equal(issued.sha256, await app.hashApiKey(issued.fullKey));
	assert.ok(bcrypt.compareSync(issued.fullKey, issued.hash));
	f.DB.db.prepare("INSERT INTO api_keys(id,kind,user_id,name,prefix,key_hash,key_sha256,scopes,created_at) VALUES('mcp','mcp','owner','ChatGPT',?,?,?,'[\"mcp:read\"]',1)").run(issued.prefix, issued.hash, issued.sha256);
	f.DB.db.exec("INSERT INTO mcp_key_mailboxes(key_id,mailbox_id) VALUES('mcp','box')");
	const mcpRequest = (key) => new Request('https://mailflare.test/mcp', {headers: {Authorization: `Bearer ${key}`}});
	assert.equal((await app.getMcpAuthentication(f.env, mcpRequest(issued.fullKey))).principal.keyId, 'mcp');
	// MCP accepts only MCP keys, whichever way the key is stored.
	assert.equal((await app.getMcpAuthentication(f.env, mcpRequest(legacyKey))).principal, null);

	// A legacy MCP key is upgraded through the MCP path as well.
	const legacyMcp = 'ep_legacyMcpKey987654321';
	f.DB.db.prepare("INSERT INTO api_keys(id,kind,user_id,name,prefix,key_hash,scopes,created_at) VALUES('old-mcp','mcp','owner','Old',?,?,'[\"mcp:read\"]',1)").run(legacyMcp.slice(0, 12), bcrypt.hashSync(legacyMcp, 10));
	assert.equal((await app.getMcpAuthentication(f.env, mcpRequest(legacyMcp))).principal.keyId, 'old-mcp');
	assert.ok(f.DB.db.prepare("SELECT key_sha256 FROM api_keys WHERE id='old-mcp'").get().key_sha256);
});

test('CPU per API request: bcrypt against SHA-256', async (t) => {
	const f = await fixture(t, {mfa: false});
	const key = 'ep_benchmarkKey000000000';
	f.DB.db.prepare("INSERT INTO api_keys(id,user_id,name,prefix,key_hash,scopes,created_at) VALUES('bench','owner','Bench',?,?,'[\"jmap\"]',1)").run(key.slice(0, 12), bcrypt.hashSync(key, 10));
	const reset = f.DB.db.prepare("UPDATE api_keys SET key_sha256=NULL, last_used_at=NULL WHERE id='bench'");
	const measure = async (runs, before) => {
		let total = 0;
		for (let run = 0; run < runs; run++) {
			before();
			const start = process.cpuUsage();
			assert.ok(await app.authenticateApiKeyValue(f.env, key));
			const used = process.cpuUsage(start);
			total += used.user + used.system;
		}
		return total / runs / 1000;
	};
	await measure(2, () => reset.run());
	const bcryptMs = await measure(10, () => reset.run());
	reset.run();
	await app.authenticateApiKeyValue(f.env, key);
	const sha256Ms = await measure(200, () => f.DB.db.exec("UPDATE api_keys SET last_used_at=NULL WHERE id='bench'"));
	t.diagnostic(`authenticateApiKeyValue CPU per request: bcrypt cost 10 ${bcryptMs.toFixed(2)} ms, SHA-256 ${sha256Ms.toFixed(3)} ms (${Math.round(bcryptMs / sha256Ms)}x less)`);
	assert.ok(sha256Ms * 10 < bcryptMs, `SHA-256 ${sha256Ms} ms should be far below bcrypt ${bcryptMs} ms`);
});

function seedCredentials(f) {
	f.DB.db.exec(`INSERT INTO api_keys(id,kind,user_id,name,prefix,key_hash,key_sha256,scopes,created_at) VALUES
		('jmap','legacy','owner','Mail app','ep_jmap00000','hash','sha-jmap','["jmap"]',1),
		('mcp','mcp','owner','ChatGPT','ep_mcp000000','hash','sha-mcp','["mcp:read"]',1);
		INSERT INTO mcp_key_mailboxes(key_id,mailbox_id) VALUES('mcp','box');
		INSERT INTO mcp_oauth_grants(user_id,key_id,issuer,audience,subject,email,enabled,created_at,updated_at) VALUES('owner','mcp','https://team.cloudflareaccess.com','aud','sub','owner@example.test',1,1,1);
		INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,status,subject,created_at) VALUES('draft','owner','box','outbound','owner@example.test','friend@example.test','draft','Proposed',1);
		INSERT INTO agent_send_approvals(id,draft_id,mailbox_id,user_id,request_key_id,revision,payload_hash,status,expires_at,created_at) VALUES('approval','draft','box','owner','mcp',1,'hash','pending',9999999999,1);`);
}

const remaining = (f) => ({
	keys: f.count('SELECT count(*) n FROM api_keys'),
	grants: f.count('SELECT count(*) n FROM mcp_oauth_grants'),
	keyMailboxes: f.count('SELECT count(*) n FROM mcp_key_mailboxes'),
	sessions: f.count('SELECT count(*) n FROM sessions'),
	devices: f.count('SELECT count(*) n FROM device_sessions'),
});

test('a password change ends every API key, the ChatGPT grant and the other sessions, including the app', async (t) => {
	const f = await fixture(t, {mfa: false});
	seedCredentials(f);
	const current = await app.createSession(f.env, 'owner');
	await app.createSession(f.env, 'owner');
	const phone = await app.createDeviceSession(f.env, 'owner', 'iPhone');
	const changed = await f.call(app.changePassword, {currentPassword: PASSWORD, newPassword: 'a new long password'}, {method: 'PATCH', headers: {'X-Mailflare-Session': current}});
	assert.equal(changed.status, 200);
	assert.deepEqual(remaining(f), {keys: 0, grants: 0, keyMailboxes: 0, sessions: 1, devices: 0});
	assert.equal((await app.getUserFromSession(f.env, current)).id, 'owner');
	assert.equal(await app.getUserFromSession(f.env, phone), null);
	assert.equal(f.DB.db.prepare("SELECT status FROM agent_send_approvals").get().status, 'cancelled');
});

test('a password reset and turning off two-factor sign-in end API keys as well', async (t) => {
	const f = await fixture(t, {mfa: false});
	seedCredentials(f);
	await app.createSession(f.env, 'owner');
	f.DB.db.prepare("INSERT INTO password_reset_tokens(id,user_id,token_hash,expires_at,created_at) VALUES('reset','owner',?,?,1)").run(await app.hashSessionToken('prt_reset-token'), Math.floor(Date.now() / 1000) + 600);
	assert.deepEqual(await app.completePasswordReset(f.env, 'prt_reset-token', 'a new long password', new Request('https://mailflare.test/')), {ok: true});
	assert.deepEqual(remaining(f), {keys: 0, grants: 0, keyMailboxes: 0, sessions: 0, devices: 0});

	const g = await fixture(t);
	seedCredentials(g);
	const current = await app.createSession(g.env, 'owner');
	await app.createDeviceSession(g.env, 'owner', 'iPhone');
	const off = await g.call(app.disableMfa, {password: PASSWORD, code: await g.code()}, {headers: {'X-Mailflare-Session': current}});
	assert.equal(off.status, 200);
	assert.deepEqual(remaining(g), {keys: 0, grants: 0, keyMailboxes: 0, sessions: 1, devices: 0});
	assert.equal(g.DB.db.prepare('SELECT totp_enabled e, totp_last_step s FROM users').get().e, 0);
});

test('creating an API key needs the current password and, with two-factor sign-in, a code', async (t) => {
	const f = await fixture(t);
	const session = await app.createSession(f.env, 'owner');
	const headers = {'X-Mailflare-Session': session};
	const body = {name: 'Mail app', scopes: ['jmap'], mailboxIds: ['box']};
	assert.equal((await f.call(app.createKey, body, {headers})).status, 400);
	const wrong = await f.call(app.createKey, {...body, password: 'nope', code: await f.code()}, {headers});
	assert.equal(wrong.status, 400);
	assert.equal((await wrong.json()).error, 'Password is incorrect');
	const noCode = await f.call(app.createKey, {...body, password: PASSWORD}, {headers});
	assert.equal(noCode.status, 400);
	assert.match((await noCode.json()).error, /authenticator/);
	assert.equal(f.count('SELECT count(*) n FROM api_keys'), 0);
	const created = await f.call(app.createKey, {...body, password: PASSWORD, code: await f.code()}, {headers});
	assert.equal(created.status, 200);
	const {key} = await created.json();
	const row = f.DB.db.prepare('SELECT key_sha256 FROM api_keys').get();
	assert.equal(row.key_sha256, await app.hashApiKey(key));
	assert.deepEqual((await app.authenticateApiKeyValue(f.env, key)).scopes, ['jmap']);

	const mcpBody = {name: 'ChatGPT', scopes: ['mcp:read'], mailboxIds: ['box'], password: PASSWORD};
	assert.equal((await f.call(app.createMcpKey, {...mcpBody, code: '000000'}, {headers})).status, 400);
	assert.equal((await f.call(app.createMcpKey, {...mcpBody, code: await f.code(1)}, {headers})).status, 200);

	const plain = await fixture(t, {mfa: false});
	const plainSession = await app.createSession(plain.env, 'owner');
	assert.equal((await plain.call(app.createKey, {...body, password: PASSWORD}, {headers: {'X-Mailflare-Session': plainSession}})).status, 200);
});

test('IPv6 clients are limited per /64, IPv4 per address', async () => {
	assert.equal(app.clientRateLimitKey('203.0.113.7'), '203.0.113.7');
	assert.equal(app.clientRateLimitKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
	assert.equal(app.clientRateLimitKey('2001:DB8:1:2::1'), '2001:db8:1:2::/64');
	assert.equal(app.clientRateLimitKey('2001:0db8:0001:0002:ffff::'), '2001:db8:1:2::/64');
	assert.equal(app.clientRateLimitKey('2001:db8::1'), '2001:db8:0:0::/64');
	assert.equal(app.clientRateLimitKey('[2001:db8:1:2::9]'), '2001:db8:1:2::/64');
	assert.equal(app.clientRateLimitKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
	assert.equal(app.clientRateLimitKey('::ffff:198.51.100.4'), '198.51.100.4');
	assert.equal(app.clientRateLimitKey('64:ff9b::198.51.100.4'), '64:ff9b:0:0::/64');
	assert.equal(app.clientRateLimitKey(''), 'unknown');
	assert.equal(app.clientRateLimitKey(null), 'unknown');
	assert.equal(app.clientRateLimitKey('not:an:address::zz'), 'not:an:address::zz');

	const keys = [];
	const env = {LOGIN_RATE_LIMIT: {limit: async ({key}) => { keys.push(key); return {success: keys.filter((item) => item === key).length <= 3}; }}};
	const from = (ip) => app.allowLoginAttempt(env, new Request('https://mailflare.test/', {headers: {'cf-connecting-ip': ip}}));
	for (let host = 1; host <= 3; host++) assert.equal(await from(`2001:db8:5:6::${host}`), true);
	assert.equal(await from('2001:db8:5:6:ffff::1'), false, 'a fresh address in the same /64 shares the count');
	assert.equal(await from('2001:db8:5:7::1'), true, 'the next /64 has its own');
});

test('backups carry the new columns and older backups restore without them', async (t) => {
	const f = await fixture(t);
	f.DB.db.exec("UPDATE users SET totp_last_step=123, mfa_failed_attempts=2, mfa_failure_window_started_at=1700000000");
	f.DB.db.exec("INSERT INTO api_keys(id,user_id,name,prefix,key_hash,key_sha256,scopes,created_at) VALUES('k','owner','Key','ep_k00000000','hash','abc','[]',1)");
	f.DB.db.exec("INSERT INTO login_challenges(id,user_id,token_hash,expires_at,failed_attempts,created_at) VALUES('c','owner','t',9999999999,3,1)");
	const exported = JSON.parse(new TextDecoder().decode(await app.exportDatabaseRecords(f.DB)));
	assert.equal(exported.tables.users[0].totp_last_step, 123);
	assert.equal(exported.tables.api_keys[0].key_sha256, 'abc');
	const bytes = (doc) => new TextEncoder().encode(JSON.stringify(doc)).buffer;

	const g = await fixture(t);
	await app.restoreDatabaseRecords(g.DB, bytes(exported));
	const user = g.DB.db.prepare('SELECT totp_last_step s, mfa_failed_attempts a FROM users').get();
	assert.deepEqual({...user}, {s: 123, a: 2});
	assert.equal(g.DB.db.prepare('SELECT key_sha256 v FROM api_keys').get().v, 'abc');
	assert.equal(g.DB.db.prepare('SELECT failed_attempts v FROM login_challenges').get().v, 3);

	// A backup made before migration 0088 has none of the columns.
	const older = structuredClone(exported);
	for (const row of older.tables.users) { delete row.totp_last_step; delete row.mfa_failed_attempts; delete row.mfa_failure_window_started_at; }
	for (const row of older.tables.api_keys) delete row.key_sha256;
	for (const row of older.tables.login_challenges) delete row.failed_attempts;
	const h = await fixture(t);
	await app.restoreDatabaseRecords(h.DB, bytes(older));
	assert.deepEqual({...h.DB.db.prepare('SELECT totp_last_step s, mfa_failed_attempts a, mfa_failure_window_started_at w FROM users').get()}, {s: null, a: 0, w: null});
	assert.equal(h.DB.db.prepare('SELECT key_sha256 v FROM api_keys').get().v, null);
	assert.equal(h.DB.db.prepare('SELECT failed_attempts v FROM login_challenges').get().v, 0);
});
