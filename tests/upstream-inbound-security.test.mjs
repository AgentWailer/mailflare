// Inbound hardening adopted from upstream (GHSA-xmp2, GHSA-rg7w, #216, #223), checked against the
// real migrations: a signed loop marker, domain forwards that do not loop, the authentication policy
// and auto-replies that do not make their recipient a trusted correspondent.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const dir = mkdtempSync(join(process.cwd(), "node_modules", "mailflare-upstream-inbound-"));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export {SqliteDatabase} from './server/runtime/sqlite-database.ts';
			export {applyMigrations} from './server/runtime/migrate.ts';
			export {getDb} from './src/db/index.ts';
			export {resolveInboundAddress} from './src/lib/email/routing.ts';
			export {forwardedMarker, isForwardedMarkerValid} from './src/lib/email/account-forwarding.ts';
			export {analyzeSpam} from './src/lib/spam/engine.ts';
			export {isBacktrackingRisk} from './src/lib/email/rule-regex-utils.ts';
			export {domainRoutingRuleSchema} from './src/lib/validators.ts';
		`,
		resolveDir: process.cwd(),
	},
	outfile: join(dir, "app.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	tsconfig: "tsconfig.json",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const app = await import(pathToFileURL(join(dir, "app.mjs")).href);

async function fixture(t) {
	const DB = new app.SqliteDatabase(":memory:");
	t.after(() => DB.db.close());
	await app.applyMigrations(DB, join(process.cwd(), "drizzle/migrations"));
	DB.db.exec(`
		INSERT INTO users(id,email,password_hash,name,role,created_at,spam_protection_enabled) VALUES ('owner','owner@example.test','hash','Owner','admin',1,1);
		INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES ('dom','owner','example.test','manual','active',1);
		INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at,use_all_domains,disabled) VALUES ('box','owner','dom','copy','personal',1,0,0);
		INSERT INTO routing_rules(id,user_id,domain_id,scope,pattern,match_field,match_operator,match_value,action,forward_to,mailbox_id,keep_copy,enabled,priority,created_at)
		VALUES ('fwd','owner','dom','domain','*','recipient','contains','*','forward','elsewhere@outside.test','box',0,1,100,1);
	`);
	return { DB, db: app.getDb({ DB }) };
}

const signedEnv = { CF_TOKEN: "server-secret" };
const headers = { "message-id": "<a1@sender.test>", from: "Sender <sender@sender.test>" };

test("only a marker this installation signed switches forwarding off", async () => {
	const marker = await app.forwardedMarker(signedEnv, headers);
	assert.match(marker, /^v2\.[0-9a-f]{64}$/);
	assert.equal(await app.isForwardedMarkerValid(signedEnv, { ...headers, "x-mailflare-forwarded": marker }), true);
	// A sender writing the old unsigned value, or copying a marker onto other mail, gains nothing.
	assert.equal(await app.isForwardedMarkerValid(signedEnv, { ...headers, "X-Mailflare-Forwarded": "1" }), false);
	assert.equal(await app.isForwardedMarkerValid(signedEnv, { ...headers, "message-id": "<other@sender.test>", "x-mailflare-forwarded": marker }), false);
	assert.equal(await app.isForwardedMarkerValid(signedEnv, headers), false);
	// Without any server secret the unsigned marker keeps working.
	assert.equal(await app.isForwardedMarkerValid({}, { ...headers, "x-mailflare-forwarded": "1" }), true);
});

test("a domain forward rule does not forward mail it already forwarded", async (t) => {
	const { db } = await fixture(t);
	const fresh = await app.resolveInboundAddress(db, "anyone@example.test", "sender@sender.test");
	assert.equal(fresh?.action, "forward");
	assert.equal(fresh?.forwardTo, "elsewhere@outside.test");
	const looped = await app.resolveInboundAddress(db, "anyone@example.test", "sender@sender.test", { alreadyForwarded: true });
	assert.equal(looped?.action, "store");
	assert.equal(looped?.mailbox?.mailboxId, "box");
});

test("a DMARC failure files a spoofed known correspondent as spam", async (t) => {
	const { DB, db } = await fixture(t);
	DB.db.exec(`INSERT INTO contacts(id,user_id,email,display_name,source,created_at) VALUES ('c1','owner','boss@company.test','Boss','outbound',1)`);
	const message = { subject: "Invoice", text: "Please pay the attached invoice today.", html: null, messageId: "<x@company.test>", fromAddr: "Boss <boss@company.test>", toAddr: "owner@example.test", ccAddr: null, bccAddr: null, replyTo: null, inReplyTo: null, references: [], date: null, attachments: [] };
	const failing = await app.analyzeSpam(db, { mailboxId: "box", userId: "owner", envelopeFrom: "boss@company.test", message, headers: { "authentication-results": "mx.cloudflare.net; dkim=fail; spf=fail; dmarc=fail" } });
	assert.equal(failing.verdict, "spam");
	assert.ok(!failing.signals.some((signal) => signal.id === "previously_sent"));
	// A forged pass added by the sender cannot hide the real failure.
	const forged = await app.analyzeSpam(db, { mailboxId: "box", userId: "owner", envelopeFrom: "boss@company.test", message, headers: { "authentication-results": "mx.cloudflare.net; dkim=pass; spf=pass; dmarc=pass, mx.cloudflare.net; dkim=fail; spf=fail; dmarc=fail" } });
	assert.equal(forged.verdict, "spam");
	const passing = await app.analyzeSpam(db, { mailboxId: "box", userId: "owner", envelopeFrom: "boss@company.test", message, headers: { "authentication-results": "mx.cloudflare.net; dkim=pass; spf=pass; dmarc=pass" } });
	assert.notEqual(passing.verdict, "spam");
});

test("rule patterns that backtrack catastrophically are refused and never run", () => {
	for (const pattern of ["(a+)+$", "(a|a)*b", "(.*)*x", "(\\w+\\s?)+$"]) assert.equal(app.isBacktrackingRisk(pattern), true, pattern);
	for (const pattern of ["^invoice", "([^.]+\\.)*example\\.com$", "@(foo|bar)\\.test$", "\\d{4,8}"]) assert.equal(app.isBacktrackingRisk(pattern), false, pattern);
	const result = app.domainRoutingRuleSchema.safeParse({ pattern: "x", matchField: "subject", matchOperator: "regex", matchValue: "(a+)+$", action: "store", mailboxId: "box" });
	assert.equal(result.success, false);
});

test("large bounded repeats and chains of repeated wildcards count as backtracking risks", () => {
	for (const pattern of ["(a{1,1000}){1,1000}", "^.*a.*b.*c.*d$", "(x{1,100})+"]) assert.equal(app.isBacktrackingRisk(pattern), true, pattern);
	for (const pattern of [".*invoice.*", "^\\d{1,8}$", "a{2,5}b"]) assert.equal(app.isBacktrackingRisk(pattern), false, pattern);
});
