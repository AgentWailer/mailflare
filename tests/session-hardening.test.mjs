// A stolen session must not be enough to take the account over or leak its mail (GHSA-j9c2 §2/§3,
// GHSA-p29w §3, GHSA-8xf8, GHSA-cjvr), checked against the real migrations and route handlers:
// security changes need the password (and the second factor), cookie mutations need this site's
// origin while app-header and API-key requests do not, and realtime and push end with the session.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { build } from "esbuild";
import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const dir = mkdtempSync(join(process.cwd(), "node_modules", "mailflare-session-hardening-"));
after(() => rmSync(dir, { recursive: true, force: true }));
// The cookie jar Next would read; a test sets the browser's cookie through the global.
writeFileSync(join(dir, "headers.mjs"), `export async function cookies(){return {get:(name)=>name==="ep_session"&&globalThis.__hardeningCookie?{value:globalThis.__hardeningCookie}:undefined,set(){},delete(){}};}`);
// Enough of the Workers runtime for the hub: the base class keeps ctx and env.
writeFileSync(join(dir, "workers.mjs"), "export const env = undefined; export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }");
await build({
	stdin: {
		contents: `
			export {SqliteDatabase} from './server/runtime/sqlite-database.ts';
			export {applyMigrations} from './server/runtime/migrate.ts';
			export {getDb} from './src/db/index.ts';
			export {apiKeys} from './src/db/schema/index.ts';
			export {generateApiKey} from './src/lib/api-keys.ts';
			export {createSession, createDeviceSession} from './src/lib/auth/session.ts';
			export {hashPassword} from './src/lib/auth/password.ts';
			export {totp} from './src/lib/auth/totp.ts';
			export {PATCH as patchProfile} from './src/app/api/settings/profile/route.ts';
			export {PATCH as patchForwarding} from './src/app/api/settings/forwarding/route.ts';
			export {PATCH as patchAccount} from './src/app/api/accounts/[id]/route.ts';
			export {PATCH as patchApiAccount} from './src/app/api/v1/accounts/[id]/route.ts';
			export {POST as createMailboxRule} from './src/app/api/routing-rules/route.ts';
			export {PATCH as patchMailboxRule} from './src/app/api/routing-rules/[id]/route.ts';
			export {POST as createDomainRule} from './src/app/api/routing-rules/domain/route.ts';
			export {PATCH as patchDomainRule} from './src/app/api/routing-rules/domain/[id]/route.ts';
			export {POST as createWebhook} from './src/app/api/webhooks/route.ts';
			export {PATCH as patchWebhook} from './src/app/api/webhooks/[id]/route.ts';
			export {POST as createTemplate} from './src/app/api/templates/route.ts';
			export {POST as logout} from './src/app/api/auth/logout/route.ts';
			export {resolveCurrentUser} from './src/lib/auth/cookies.ts';
			export {RealtimeHub} from './src/lib/realtime/hub.ts';
			export {sendPushNotifications} from './src/lib/push/server.ts';
		`,
		resolveDir: process.cwd(),
	},
	outfile: join(dir, "app.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	tsconfig: "tsconfig.json",
	alias: { "next/headers": join(dir, "headers.mjs"), "next/server": "next/server.js", "cloudflare:workers": join(dir, "workers.mjs") },
	logLevel: "silent",
});
const app = await import(pathToFileURL(join(dir, "app.mjs")).href);

const PASSWORD = "correct horse battery";
const ORIGIN = "https://mailflare.test";

async function fixture(t, { totpSecret = null } = {}) {
	const DB = new app.SqliteDatabase(":memory:");
	await app.applyMigrations(DB, join(process.cwd(), "drizzle/migrations"));
	const sent = [];
	const env = { DB, MAILFLARE_RUNTIME: "node", CF_TOKEN: "test-token", EMAIL: { send: async (message) => { sent.push(message); return { messageId: "<notice@example.test>" }; } } };
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { DB.db.close(); delete globalThis.__mailflareNodeEnv; delete globalThis.__hardeningCookie; });
	DB.db.prepare(`INSERT INTO users(id,email,password_hash,name,role,is_primary_admin,reset_email,totp_secret,totp_enabled,created_at) VALUES ('owner','owner@example.test',?,'Owner','admin',1,'old@else.test',?,?,1)`)
		.run(app.hashPassword(PASSWORD), totpSecret, totpSecret ? 1 : 0);
	DB.db.exec(`
		INSERT INTO users(id,email,password_hash,name,role,created_by_user_id,created_at) VALUES ('anna','anna@example.test','x','Anna','user','owner',1);
		INSERT INTO domains(id,user_id,hostname,zone_id,status,sending_provider,sending_enabled,created_at) VALUES ('dom','owner','example.test','zone1','active','cloudflare',1,1);
		INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES ('box','owner','dom','owner','personal',1),('annabox','anna','dom','anna','personal',1);
	`);
	// Cloudflare knows one verified forwarding destination outside the installation.
	t.mock.method(globalThis, "fetch", async (url) => {
		const path = String(url);
		if (path.endsWith("/zones/zone1")) return Response.json({ success: true, result: { account: { id: "acc" } } });
		if (path.includes("/email/routing/addresses")) return Response.json({ success: true, result: [{ email: "thief@else.test", verified: "2026-01-01T00:00:00Z" }] });
		return new Response(null, { status: 201 });
	});
	const cookie = await app.createSession(env, "owner");
	const device = await app.createDeviceSession(env, "owner", "Phone");
	// A same-origin browser request carrying the session cookie.
	const browser = (method, path, body, headers = {}) => {
		globalThis.__hardeningCookie = cookie;
		return new Request(ORIGIN + path, { method, headers: { "Content-Type": "application/json", Cookie: `ep_session=${cookie}`, Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
	};
	const user = () => DB.db.prepare("SELECT reset_email AS resetEmail, forwarding_email AS forwardingEmail FROM users WHERE id='owner'").get();
	return { DB, env, sent, cookie, device, browser, user };
}

const params = (id) => ({ params: Promise.resolve({ id }) });
const answer = async (response) => ({ status: response.status, body: await response.json() });

test("a new recovery address needs the password; the previous address is told", async (t) => {
	const f = await fixture(t);
	let result = await answer(await app.patchProfile(f.browser("PATCH", "/api/settings/profile", { name: "Owner", resetEmail: "thief@else.test" })));
	assert.equal(result.status, 403);
	assert.equal(result.body.code, "reauth_required");
	assert.equal(result.body.totpRequired, false);
	result = await answer(await app.patchProfile(f.browser("PATCH", "/api/settings/profile", { name: "Owner", resetEmail: "thief@else.test", reauth: { password: "guess" } })));
	assert.equal(result.body.code, "reauth_failed");
	assert.equal(f.user().resetEmail, "old@else.test", "nothing is saved without the proof");
	assert.equal(f.sent.length, 0);

	result = await answer(await app.patchProfile(f.browser("PATCH", "/api/settings/profile", { name: "Owner", resetEmail: "new@else.test", reauth: { password: PASSWORD } })));
	assert.equal(result.status, 200);
	assert.equal(f.user().resetEmail, "new@else.test");
	assert.deepEqual(f.sent.map((message) => message.to), [["old@else.test"]], "the previous recovery address hears about it");
	assert.match(f.sent[0].text, /no longer sent to old@else\.test/);

	// Renaming, re-saving the same address and removing it need no proof.
	assert.equal((await app.patchProfile(f.browser("PATCH", "/api/settings/profile", { name: "Renamed", resetEmail: "NEW@else.test" }))).status, 200);
	assert.equal((await app.patchProfile(f.browser("PATCH", "/api/settings/profile", { name: "Renamed", resetEmail: "" }))).status, 200);
	assert.equal(f.user().resetEmail, null);
});

test("with two-factor sign-in a change also needs a current code, and says so before checking the password", async (t) => {
	const secret = "JBSWY3DPEHPK3PXP";
	const f = await fixture(t, { totpSecret: secret });
	const body = { forwardingEmail: "thief@else.test" };
	let result = await answer(await app.patchForwarding(f.browser("PATCH", "/api/settings/forwarding", { ...body, reauth: { password: "guess" } })));
	assert.equal(result.status, 403);
	assert.deepEqual([result.body.code, result.body.totpRequired], ["reauth_required", true], "a missing code is asked for without judging the password");
	result = await answer(await app.patchForwarding(f.browser("PATCH", "/api/settings/forwarding", { ...body, reauth: { password: PASSWORD, code: "000000" } })));
	assert.equal(result.body.code, "reauth_failed");
	assert.equal(f.user().forwardingEmail, null);
	result = await answer(await app.patchForwarding(f.browser("PATCH", "/api/settings/forwarding", { ...body, reauth: { password: PASSWORD, code: await app.totp(secret) } })));
	assert.equal(result.status, 200);
	assert.equal(f.user().forwardingEmail, "thief@else.test");
});

test("an installed app's session needs the same proof: the app header skips the origin check, not the password", async (t) => {
	const f = await fixture(t);
	const fromApp = (body) => new Request(ORIGIN + "/api/settings/forwarding", { method: "PATCH", headers: { "Content-Type": "application/json", "X-Mailflare-Session": f.device }, body: JSON.stringify(body) });
	assert.equal((await answer(await app.patchForwarding(fromApp({ forwardingEmail: "thief@else.test" })))).body.code, "reauth_required");
	assert.equal((await app.patchForwarding(fromApp({ forwardingEmail: "me@else.test", reauth: { password: PASSWORD } }))).status, 200);
});

test("an administrator confirms a managed account's new forwarding address; an API key may not set its owner's own", async (t) => {
	const f = await fixture(t);
	const edit = { name: "Anna", role: "user", disabled: false, canManageMailboxes: false, forwardingEmail: "thief@else.test" };
	assert.equal((await answer(await app.patchAccount(f.browser("PATCH", "/api/accounts/anna", edit), params("anna")))).body.code, "reauth_required");
	assert.equal((await app.patchAccount(f.browser("PATCH", "/api/accounts/anna", { ...edit, reauth: { password: PASSWORD } }), params("anna"))).status, 200);
	assert.equal(f.DB.db.prepare("SELECT forwarding_email AS v FROM users WHERE id='anna'").get().v, "thief@else.test");

	const key = await app.generateApiKey();
	await app.getDb(f.env).insert(app.apiKeys).values({ id: "key", userId: "owner", name: "automation", prefix: key.prefix, keyHash: key.hash, keySha256: key.sha256, scopes: JSON.stringify(["accounts"]) });
	const viaKey = (id, body) => app.patchApiAccount(new Request(ORIGIN + "/api/v1/accounts/" + id, { method: "PATCH", headers: { Authorization: "Bearer " + key.fullKey, "Content-Type": "application/json" }, body: JSON.stringify(body) }), params(id));
	assert.equal((await viaKey("anna", { ...edit, forwardingEmail: "other@else.test" })).status, 200, "a key keeps managing the accounts it manages, without a browser origin");
	const own = await answer(await viaKey("owner", { name: "Owner", role: "admin", disabled: false, canManageMailboxes: true, forwardingEmail: "thief@else.test" }));
	assert.deepEqual([own.status, own.body.code], [403, "reauth_required"]);
	assert.equal(f.user().forwardingEmail, null);
});

test("forward rules to outside addresses need the proof on create, re-enable and widening, not for mailboxes of the user", async (t) => {
	const f = await fixture(t);
	const rule = { mailboxId: "box", matchField: "sender", matchOperator: "exact", matchValue: "boss@corp.test", forwardTo: "thief@else.test", enabled: true };
	assert.equal((await answer(await app.createMailboxRule(f.browser("POST", "/api/routing-rules", rule)))).body.code, "reauth_required");
	const created = await answer(await app.createMailboxRule(f.browser("POST", "/api/routing-rules", { ...rule, reauth: { password: PASSWORD } })));
	assert.equal(created.status, 200);
	const id = created.body.id;
	// Switching it off and re-saving it unchanged need nothing; on again, or matching more, does.
	assert.equal((await app.patchMailboxRule(f.browser("PATCH", "/api/routing-rules/" + id, { ...rule, enabled: false }), params(id))).status, 200);
	assert.equal((await answer(await app.patchMailboxRule(f.browser("PATCH", "/api/routing-rules/" + id, rule), params(id)))).body.code, "reauth_required");
	assert.equal((await app.patchMailboxRule(f.browser("PATCH", "/api/routing-rules/" + id, { ...rule, reauth: { password: PASSWORD } }), params(id))).status, 200);
	assert.equal((await app.patchMailboxRule(f.browser("PATCH", "/api/routing-rules/" + id, rule), params(id))).status, 200);
	assert.equal((await answer(await app.patchMailboxRule(f.browser("PATCH", "/api/routing-rules/" + id, { ...rule, matchOperator: "contains", matchValue: "@" }), params(id)))).body.code, "reauth_required");

	// Domain rules: a forward into one of the user's own mailboxes is internal; an outside one is not.
	const domainRule = { domainId: "dom", action: "forward", matchField: "recipient", matchOperator: "contains", matchValue: "*", forwardTo: "owner@example.test", enabled: true };
	const internal = await answer(await app.createDomainRule(f.browser("POST", "/api/routing-rules/domain", domainRule)));
	assert.equal(internal.status, 200);
	assert.equal((await answer(await app.patchDomainRule(f.browser("PATCH", "/api/routing-rules/domain/" + internal.body.id, { ...domainRule, forwardTo: "thief@else.test" }), params(internal.body.id)))).body.code, "reauth_required");
	assert.equal((await answer(await app.createDomainRule(f.browser("POST", "/api/routing-rules/domain", { ...domainRule, forwardTo: "unclaimed@example.test" })))).body.code, "reauth_required", "an unclaimed address on an own domain counts as outside");
	assert.equal(f.DB.db.prepare("SELECT count(*) AS n FROM routing_rules WHERE forward_to='unclaimed@example.test'").get().n, 0);
});

test("webhooks need the proof to be created, pointed elsewhere, given more events or switched back on", async (t) => {
	const f = await fixture(t);
	// A public https host: webhook targets are checked against reserved names since the performance round.
	const hook = { url: "https://hooks.example.net/in", events: ["message.inbound"] };
	assert.equal((await answer(await app.createWebhook(f.browser("POST", "/api/webhooks", hook)))).body.code, "reauth_required");
	const created = await answer(await app.createWebhook(f.browser("POST", "/api/webhooks", { ...hook, reauth: { password: PASSWORD } })));
	assert.equal(created.status, 200);
	const patch = (body) => app.patchWebhook(f.browser("PATCH", "/api/webhooks/" + created.body.id, body), params(created.body.id));
	assert.equal((await patch({ enabled: false })).status, 200);
	assert.equal((await patch({ description: "CRM" })).status, 200);
	assert.equal((await answer(await patch({ enabled: true }))).body.code, "reauth_required");
	assert.equal((await answer(await patch({ url: "https://thief.example.org/" }))).body.code, "reauth_required");
	assert.equal((await answer(await patch({ events: ["message.inbound", "message.outbound"] }))).body.code, "reauth_required");
	assert.equal((await patch({ enabled: true, reauth: { password: PASSWORD } })).status, 200);
});

test("cookie mutations need this site's origin; the app header, API keys and reads do not", async (t) => {
	const f = await fixture(t);
	const template = { mailboxId: "box", from: "owner@example.test", title: "Hello", html: "<p>Hi</p>" };
	const crossSite = f.browser("POST", "/api/templates", template, { Origin: "https://attacker.test", "Sec-Fetch-Site": "cross-site" });
	const refused = await app.createTemplate(crossSite);
	assert.equal(refused.status, 403);
	assert.equal((await refused.json()).error, "Invalid origin");
	assert.equal((await app.resolveCurrentUser(f.env, f.browser("POST", "/api/x", null, { Origin: "https://evil.example.test", "Sec-Fetch-Site": "same-site" }))).failure, "origin", "a sibling subdomain is not this site");
	const noOrigin = new Request(ORIGIN + "/api/x", { method: "DELETE", headers: { Cookie: `ep_session=${f.cookie}` } });
	assert.equal((await app.resolveCurrentUser(f.env, noOrigin)).failure, "origin", "a cookie mutation without any origin is refused");
	assert.equal((await app.resolveCurrentUser(f.env, f.browser("GET", "/api/x", null, { Origin: "https://attacker.test", "Sec-Fetch-Site": "cross-site" }))).user?.id, "owner", "reads are not mutations");

	assert.equal((await app.createTemplate(f.browser("POST", "/api/templates", template))).status, 201);
	delete globalThis.__hardeningCookie;
	const fromApp = new Request(ORIGIN + "/api/templates", { method: "POST", headers: { "Content-Type": "application/json", "X-Mailflare-Session": f.device }, body: JSON.stringify({ ...template, title: "From the app" }) });
	assert.equal((await app.createTemplate(fromApp)).status, 201, "the app's header session carries no cookie and needs no origin");
	const bearer = new Request(ORIGIN + "/api/x", { method: "POST", headers: { Authorization: "Bearer " + f.cookie } });
	assert.equal((await app.resolveCurrentUser(f.env, bearer)).user?.id, "owner", "a bearer token is never sent by a browser on its own");
});

function socketsFor(...attachments) {
	return attachments.map((attachment) => ({ attachment, sent: [], closed: null, deserializeAttachment() { return this.attachment; }, send(message) { this.sent.push(message); }, close(code) { this.closed = code; } }));
}

test("a realtime socket stops receiving once its session is signed out", async (t) => {
	const f = await fixture(t);
	const [cookieSession, deviceSession] = f.DB.db.prepare("SELECT id FROM sessions WHERE user_id='owner' ORDER BY expires_at").all().map((row) => row.id);
	const sockets = socketsFor({ userId: "owner", sessionId: cookieSession }, { userId: "owner", sessionId: deviceSession }, { userId: "owner" });
	const hub = new app.RealtimeHub({ getWebSockets: () => sockets }, f.env);
	const notify = () => hub.fetch(new Request("https://mailflare-realtime/notify", { method: "POST", body: JSON.stringify({ type: "new_message", mailboxId: "box", messageId: "m1" }) }));

	assert.equal((await notify()).status, 204);
	assert.deepEqual(sockets.map((socket) => socket.sent.length), [1, 1, 0], "a socket without a recorded session gets nothing");
	assert.equal(sockets[2].closed, 1008);

	// The browser signs out; its socket is closed at the next delivery, the app's keeps working.
	assert.equal((await app.logout(f.browser("POST", "/api/auth/logout"))).status, 200);
	await notify();
	assert.deepEqual(sockets.map((socket) => socket.sent.length), [1, 2, 0]);
	assert.equal(sockets[0].closed, 1008);

	// The heartbeat notices too, without any mail arriving.
	f.DB.db.prepare("UPDATE users SET disabled=1 WHERE id='owner'").run();
	await hub.webSocketMessage(sockets[1], JSON.stringify({ type: "ping", revision: null }));
	assert.equal(sockets[1].sent.length, 2, "no revision answer for an account that was switched off");
	assert.equal(sockets[1].closed, 1008);
});

test("Web Push stops for a session that signed out", async (t) => {
	const f = await fixture(t);
	const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
	f.env.VAPID_PUBLIC_KEY = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
	f.env.VAPID_PRIVATE_KEY = (await crypto.subtle.exportKey("jwk", pair.privateKey)).d;
	f.env.VAPID_SUBJECT = ORIGIN;
	const receiver = createECDH("prime256v1");
	receiver.generateKeys();
	const keys = [receiver.getPublicKey().toString("base64url"), randomBytes(16).toString("base64url")];
	for (const [index, session] of f.DB.db.prepare("SELECT id FROM sessions WHERE user_id='owner' ORDER BY expires_at").all().entries()) {
		f.DB.db.prepare("INSERT INTO push_subscriptions(id,user_id,session_id,endpoint,p256dh,auth,created_at,updated_at) VALUES (?,?,?,?,?,?,1,1)").run("push" + index, "owner", session.id, "https://web.push.apple.com/device" + index, ...keys);
	}
	f.DB.db.exec("INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,status,read,created_at) VALUES ('m1','owner','box','inbound','sam@corp.test','owner@example.test','received',0,1)");
	const pushes = () => globalThis.fetch.mock.calls.map((call) => String(call.arguments[0])).filter((url) => url.startsWith("https://web.push.apple.com/"));
	const payload = { type: "new_message", mailboxId: "box", messageId: "m1", from: "sam@corp.test", fromName: "Sam", subject: "Hi" };

	await app.sendPushNotifications(f.env, ["owner"], payload);
	assert.equal(pushes().length, 2);
	assert.equal((await app.logout(f.browser("POST", "/api/auth/logout"))).status, 200);
	await app.sendPushNotifications(f.env, ["owner"], payload);
	assert.deepEqual(pushes().slice(2), ["https://web.push.apple.com/device1"], "only the session that is still signed in hears about new mail");
});
