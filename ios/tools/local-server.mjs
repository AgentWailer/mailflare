// A Mailflare for the simulator to talk to: the built Worker over a local database and bucket
// filled with made-up mail. Nothing here touches production or needs credentials.
//
//   npm run build                              (once, and after server changes)
//   node ios/tools/local-server.mjs            (runs until stopped)
//
// In the app: server http://127.0.0.1:8799, any access key (nothing checks it locally),
// sign in as anna@example.test or admin@example.test with the password printed below. Only
// ben@links.example.test can send: his messages, large files as links included, go out.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import http from 'node:http';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import bcrypt from 'bcryptjs';

const root = process.cwd();
const port = Number(process.env.PORT ?? 8799);
// The fixture has no model to ask. A second address passes everything on to the server above
// and answers the assistant's own requests with a fixed conversation, so its screens can be walked through.
const assistantPort = Number(process.env.ASSISTANT_PORT ?? port - 1);
assert(existsSync('dist/server/wrangler.json'), 'Run "npm run build" first.');
const built = JSON.parse(readFileSync('dist/server/wrangler.json', 'utf8'));
const database = built.d1_databases.find((item) => item.binding === 'DB');
const bucket = built.r2_buckets.find((item) => item.binding === 'BUCKET');
// Large files go as download links only when FILES_ORIGIN is set; the preview reads it from the
// built Worker's .dev.vars, which holds nothing else here. Its host must differ from the app's:
// a request to the download host never reaches the app, so the app is 127.0.0.1 and links are localhost.
const filesVars = 'dist/server/.dev.vars';
const filesOrigin = `http://localhost:${port}`;
const fixtureVars = `FILES_ORIGIN='${filesOrigin}'\n`;
for (const file of ['.dev.vars', filesVars]) {
	assert(!existsSync(file) || (file === filesVars && readFileSync(file, 'utf8') === fixtureVars), `${file} would bring local secrets into this fixture`);
}

const temporary = mkdtempSync(join(tmpdir(), 'mailflare-ios-server-'));
const state = join(temporary, 'state');
const configPath = join(temporary, 'wrangler.json');
writeFileSync(configPath, JSON.stringify({
	name: 'mailflare-ios-fixture',
	compatibility_date: built.compatibility_date,
	d1_databases: [{binding: 'DB', database_name: 'ios-fixture', database_id: database.database_id, migrations_dir: resolve('drizzle/migrations')}],
	r2_buckets: [{binding: 'BUCKET', bucket_name: bucket.bucket_name}],
}));
const env = {...process.env, XDG_CONFIG_HOME: temporary, CLOUDFLARE_REMOTE_BINDINGS: 'false', CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false', WRANGLER_SEND_METRICS: 'false', MAILFLARE_LOCAL_STATE_PATH: state};
for (const key of Object.keys(env)) if (/^(CF_|CLOUDFLARE_API_|TURNSTILE_|NEXT_PUBLIC_TURNSTILE_|AWS_|R2_)/.test(key)) delete env[key];

async function wrangler(args) {
	const child = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args, '--config', configPath, '--persist-to', state], {cwd: root, env, stdio: ['ignore', 'pipe', 'pipe']});
	let output = '';
	for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
	const [code] = await once(child, 'exit');
	assert.equal(code, 0, `Local fixture command failed: ${output.slice(-4000)}`);
}

const password = 'Simulator fixture password!';
const hash = bcrypt.hashSync(password, 10);
const now = Math.floor(Date.now() / 1000);
const quote = (value) => (value === null || value === undefined ? 'NULL' : "'" + String(value).replaceAll("'", "''") + "'");

const messages = [];
const add = (id, fields) => messages.push({
	id, user: 'anna', mailbox: 'box-anna', direction: 'inbound', from: 'Sender <sender@example.org>', to: 'anna@example.test', cc: null,
	subject: 'Note', snippet: null, text: null, html: null, status: 'received', category: 'primary', read: 0, starred: 0, thread: null, snoozed: null, age: 0, ...fields,
});

add('m-termin-1', {from: 'Anna Krüger <anna.krueger@example.org>', subject: 'Termin am Donnerstag', text: 'Hallo,\n\npasst dir Donnerstag um 14 Uhr? Ich bringe die Unterlagen mit.\n\nViele Grüße\nAnna', thread: 't-termin', read: 1, age: 3 * 3600});
add('m-termin-2', {direction: 'outbound', from: 'anna@example.test', to: 'Anna Krüger <anna.krueger@example.org>', subject: 'Re: Termin am Donnerstag', status: 'sent', read: 1, thread: 't-termin', age: 2 * 3600,
	html: '<p>Hallo Anna,</p><p>ja, 14 Uhr passt gut.</p><div class="mailflare-quote" data-mailflare-quote="1"><p>Am Donnerstag schrieb Anna Krüger:</p><blockquote>passt dir Donnerstag um 14 Uhr? Ich bringe die Unterlagen mit.</blockquote></div>'});
add('m-termin-3', {from: 'Anna Krüger <anna.krueger@example.org>', subject: 'Re: Termin am Donnerstag', text: 'Prima, dann bis Donnerstag. Die Unterlagen hängen an.', thread: 't-termin', starred: 1, age: 20 * 60});
add('m-newsletter', {from: 'Stadtbibliothek <newsletter@bibliothek.example>', subject: 'Neu im Dezember: Lesungen und Öffnungszeiten', category: 'promotions', age: 5 * 3600,
	html: '<html><head><style>body{background-color:#FFFFFF;-webkit-text-size-adjust:100%}.hero{background:#0b57d0;color:#fff;padding:24px;border-radius:12px}h1{margin:0 0 8px}</style></head><body><div class="hero"><h1>Dezember in der Bibliothek</h1><p>Lesungen, Bastelnachmittage und neue Öffnungszeiten.</p></div><p><img src="https://images.example.invalid/lesung.jpg" alt="Lesung im Lesesaal" width="560"></p><table width="100%" cellpadding="8"><tr><td><b>5. Dezember</b></td><td>Krimilesung mit Musik</td></tr><tr><td><b>12. Dezember</b></td><td>Bastelnachmittag für Kinder</td></tr></table><p><a href="https://example.org/programm">Zum ganzen Programm</a></p><div style="background:#232f3e;color:#ffffff;padding:8px 12px;font-weight:bold">Mein Konto</div><table width="100%" style="background:#ffffff;border:1px solid #d5d9d9"><tr><td style="padding:12px">Neue Öffnungszeiten ab Januar: Montag bis Freitag von 10 bis 19 Uhr.</td></tr></table><p style="color:#0f1111;-webkit-text-fill-color:#0f1111">Ihr Ausweis läuft am 31. Dezember ab.</p><p><a href="https://example.org/konto" style="display:inline-block;background:#ffd814;color:#0f1111;padding:8px 16px;border-radius:20px;text-decoration:none">Ausweis verlängern</a></p><script>document.title="x"</script></body></html>'});
add('m-rechnung', {from: 'Stadtwerke <service@stadtwerke.example>', subject: 'Ihre Abrechnung für November', category: 'invoices', text: 'Guten Tag,\n\nanbei erhalten Sie Ihre Abrechnung für November.\nDer Betrag von 84,20 € wird am 5. Dezember abgebucht.\n\nMehr dazu: https://example.org/abrechnung.', age: 26 * 3600});
add('m-bahn', {from: 'Deutsche Bahn <buchung@bahn.example>', subject: 'Ihre Buchung nach Hamburg', category: 'orders', read: 1, text: 'Vielen Dank für Ihre Buchung.\nHinfahrt: 9. Dezember, 08:12 Uhr.', age: 30 * 3600});
add('m-kita', {from: 'Kita Sonnenschein <leitung@kita.example>', subject: 'Elternabend am 9. Dezember', read: 1, text: 'Liebe Eltern,\n\nam 9. Dezember um 19 Uhr findet unser Elternabend statt.', age: 3 * 86400});
add('m-angebot', {from: '"Hahn, Markus" <markus.hahn@dachbau.example>', subject: 'Angebot Dach', read: 1, text: 'Sehr geehrte Frau Beispiel,\n\nanbei das überarbeitete Angebot.', age: 4 * 86400});
add('m-snoozed', {from: 'Versicherung <service@versicherung.example>', subject: 'Unterlagen nachreichen', snoozed: now + 2 * 86400, text: 'Bitte reichen Sie die Unterlagen bis Monatsende nach.', age: 2 * 86400});
add('m-spoof', {from: '"service@bank.example" <angreifer@boese.example>', subject: 'Ihr Konto wurde gesperrt', text: 'Bitte bestätigen Sie Ihre Daten.', status: 'spam', age: 6 * 3600});
add('m-draft', {direction: 'outbound', from: 'anna@example.test', to: '', subject: '', status: 'draft', read: 1, text: 'Angefangen …', age: 3600});
add('m-team', {user: 'admin', mailbox: 'box-team', to: 'team@example.test', from: 'Kundin <kundin@example.org>', subject: 'Frage zur Bestellung', text: 'Guten Tag, wann wird meine Bestellung geliefert?', age: 90 * 60});
add('m-old', {from: 'Archivar <archiv@example.org>', subject: 'Älter als das Offline-Fenster', read: 1, text: 'Diese Mail ist 45 Tage alt.', age: 45 * 86400});
for (let i = 0; i < 70; i++) {
	add('m-bulk-' + String(i).padStart(2, '0'), {from: `Absender ${i + 1} <absender${i + 1}@example.org>`, subject: `Rundschreiben Nr. ${i + 1}`, read: i % 3 === 0 ? 0 : 1, text: `Dies ist das Rundschreiben Nr. ${i + 1}.`, age: 5 * 86400 + i * 7200});
}

const pdf = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length 52>>stream\nBT /F1 18 Tf 40 110 Td (Unterlagen zum Termin) Tj ET\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n';

const sql = `
INSERT INTO users (id,email,password_hash,name,role,is_primary_admin,allow_external_content,created_at) VALUES ('anna','anna@example.test',${quote(hash)},'Anna Beispiel','user',0,0,${now}),('admin','admin@example.test',${quote(hash)},'Admin Beispiel','admin',1,1,${now});
INSERT INTO domains (id,user_id,hostname,zone_id,status,created_at) VALUES ('domain','admin','example.test','synthetic-local-zone','active',${now});
INSERT INTO mailboxes (id,user_id,domain_id,local_part,display_name,type,created_at) VALUES ('box-anna','anna','domain','anna','Anna Beispiel','personal',${now}),('box-admin','admin','domain','admin','Admin Beispiel','personal',${now}),('box-team','admin','domain','team','Team','shared',${now});
-- Ben's domain sends (the local Worker only writes the mail to a file), so a message with a large file can go out and leave its link behind.
INSERT INTO users (id,email,password_hash,name,role,is_primary_admin,allow_external_content,created_at) VALUES ('ben','ben@links.example.test',${quote(hash)},'Ben Beispiel','user',0,0,${now});
INSERT INTO domains (id,user_id,hostname,zone_id,status,sending_provider,sending_enabled,created_at) VALUES ('domain-links','admin','links.example.test','synthetic-local-zone-links','active','cloudflare',1,${now});
INSERT INTO mailboxes (id,user_id,domain_id,local_part,display_name,type,created_at) VALUES ('box-ben','ben','domain-links','ben','Ben Beispiel','personal',${now});
INSERT INTO mailbox_access (id,user_id,mailbox_id,permission,created_at) VALUES ('access-anna-team','anna','box-team','read_only',${now});
INSERT INTO folders (id,user_id,mailbox_id,name,color,created_at) VALUES ('folder-haus','anna','box-anna','Haus','#16a34a',${now});
INSERT INTO contacts (id,user_id,email,display_name,source,created_at) VALUES ('contact-anna','anna','anna.krueger@example.org','Anna Krüger','manual',${now});
${messages.map((m) => `INSERT INTO messages (id,user_id,mailbox_id,direction,from_addr,to_addr,cc_addr,subject,snippet,text_body,html_body,status,category,read,starred,thread_id,snoozed_until,created_at) VALUES (${[m.id, m.user, m.mailbox, m.direction, m.from, m.to, m.cc, m.subject, m.snippet ?? (m.text ?? '').replace(/\s+/g, ' ').slice(0, 140), m.text, m.html, m.status, m.category].map(quote).join(',')},${m.read},${m.starred},${quote(m.thread)},${m.snoozed ?? 'NULL'},${now - m.age});`).join('\n')}
INSERT INTO message_labels (message_id,folder_id) VALUES ('m-angebot','folder-haus');
INSERT INTO message_attachments (id,message_id,filename,content_type,size,r2_key,disposition,created_at) VALUES ('att-unterlagen','m-termin-3','Unterlagen.pdf','application/pdf',${Buffer.byteLength(pdf)},'fixture/att-unterlagen','attachment',${now});
`;

let preview;

const json = (response, status, body) => { response.writeHead(status, {'Content-Type': 'application/json'}); response.end(JSON.stringify(body)); };
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const proposal = {action: 'move_email', status: 'pending_approval', emailIds: ['m-angebot'], destination: 'archived', emails: [{id: 'm-angebot', subject: 'Angebot Dach', status: 'received'}]};
const history = [
	{id: 'chat_1', conversationId: 'conv_demo', role: 'user', content: 'Was ist neu?', toolName: null, createdAt: new Date(Date.now() - 60_000).toISOString()},
	{id: 'chat_2', conversationId: 'conv_demo', role: 'assistant', content: 'Nichts Dringendes.', toolName: null, createdAt: new Date(Date.now() - 55_000).toISOString()},
];
async function standIn(request, response) {
	const url = new URL(request.url, 'http://local');
	if (!url.pathname.startsWith('/api/agent/') && url.pathname !== '/api/compose/refine') return false;
	if (!request.headers['x-mailflare-session']) { json(response, 401, {error: 'Unauthorized'}); return true; }
	let body = '';
	for await (const chunk of request) body += chunk;
	const sent = body ? JSON.parse(body) : {};
	if (url.pathname === '/api/agent/availability') json(response, 200, {enabled: true});
	else if (url.pathname === '/api/agent/conversations') json(response, 200, {conversations: [{id: 'conv_demo', title: 'Was ist neu?'}]});
	else if (url.pathname === '/api/agent/conversations/conv_demo') json(response, 200, request.method === 'DELETE' ? {ok: true} : {messages: history});
	else if (url.pathname === '/api/compose/refine') {
		await pause(600);
		if (sent.action === 'compose' && !sent.instruction) json(response, 400, {code: 'invalid_request'});
		else json(response, 200, {text: sent.action === 'refine' ? 'Hallo Anna,\n\nvielen Dank, das passt mir gut.' : 'Guten Tag,\n\nvielen Dank für die Abrechnung. Ich melde mich, falls Fragen offen sind.'});
	} else if (url.pathname === '/api/agent/chat') {
		response.writeHead(200, {'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Conversation-Id': 'conv_new'});
		const emit = async (event, ms = 150) => { response.write(JSON.stringify(event) + '\n'); await pause(ms); };
		await emit({type: 'conversation', conversationId: 'conv_new'});
		await emit({type: 'reasoning', text: 'Ich sehe im Posteingang nach.'});
		await emit({type: 'tool', id: 'call_1', name: 'list_emails', state: 'running'}, 500);
		await emit({type: 'tool', id: 'call_1', name: 'list_emails', state: 'complete', recordId: 'chat_tool_1', result: {emails: [
			{id: 'm-termin-3', subject: 'Re: Termin am Donnerstag', from: 'anna.krueger@example.org', status: 'received'},
			{id: 'm-rechnung', subject: 'Ihre Abrechnung für November', from: 'service@stadtwerke.example', status: 'received'},
		]}});
		for (const text of ['Zwei Dinge brauchen dich:\n\n', '- **Anna Krüger** bestätigt den Termin am Donnerstag.\n', '- Die [Abrechnung der Stadtwerke](/invoices/m-rechnung) ist da.\n\n', 'Das Angebot vom Dachbau kann ins Archiv, und für Anna liegt eine Antwort als Entwurf bereit.']) await emit({type: 'text', text});
		await emit({type: 'tool', id: 'call_2', name: 'move_email', state: 'complete', recordId: 'chat_tool_2', result: proposal});
		await emit({type: 'tool', id: 'call_3', name: 'draft_reply', state: 'complete', recordId: 'chat_tool_3', result: {draftId: 'm-draft', revision: 1, status: 'draft'}});
		await emit({type: 'done'}, 0);
		response.end();
	} else if (url.pathname === '/api/agent/actions/confirm') json(response, 200, {...proposal, status: 'approved', result: {moved: 1}});
	else if (url.pathname === '/api/agent/approvals') json(response, 200, {approvalId: 'approval_demo', status: 'pending_approval', snapshot: {from: 'anna@example.test', to: 'anna.krueger@example.org', cc: null, bcc: null, subject: 'Re: Termin am Donnerstag', text: 'Hallo Anna,\n\nDonnerstag um 14 Uhr passt. Bis dann!', html: null, scheduledAt: null, attachments: []}});
	else if (url.pathname === '/api/agent/approvals/approval_demo/confirm') json(response, 200, {status: 'sent', messageId: 'm-sent-demo', scheduled: false});
	else json(response, 404, {error: 'Not found'});
	return true;
}
const assistant = http.createServer(async (request, response) => {
	try {
		if (await standIn(request, response)) return;
		const upstream = http.request({host: '127.0.0.1', port, path: request.url, method: request.method, headers: request.headers}, (answer) => {
			response.writeHead(answer.statusCode ?? 502, answer.headers);
			answer.pipe(response);
		});
		upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
		request.pipe(upstream);
	} catch {
		if (!response.headersSent) response.writeHead(500);
		response.end();
	}
});
const stop = () => { assistant.close(); preview?.kill('SIGTERM'); rmSync(temporary, {recursive: true, force: true}); rmSync(filesVars, {force: true}); };
process.on('SIGINT', () => { stop(); process.exit(0); });
process.on('SIGTERM', () => { stop(); process.exit(0); });
try {
	await wrangler(['d1', 'migrations', 'apply', 'DB', '--local']);
	const sqlPath = join(temporary, 'fixture.sql');
	writeFileSync(sqlPath, sql);
	await wrangler(['d1', 'execute', 'DB', '--local', '--file', sqlPath]);
	const pdfPath = join(temporary, 'Unterlagen.pdf');
	writeFileSync(pdfPath, pdf);
	await wrangler(['r2', 'object', 'put', `${bucket.bucket_name}/fixture/att-unterlagen`, '--local', '--file', pdfPath, '--content-type', 'application/pdf']);
	writeFileSync(filesVars, fixtureVars);
	preview = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {cwd: root, env, stdio: ['ignore', 'inherit', 'inherit']});
	for (let attempt = 0; ; attempt++) {
		assert(attempt < 240, 'The server did not come up');
		assert(preview.exitCode === null, 'The server exited');
		try {
			const response = await fetch(`http://127.0.0.1:${port}/api/auth/me`, {signal: AbortSignal.timeout(1000)});
			await response.body?.cancel();
			if (response.status === 401) break;
		} catch { /* not up yet */ }
		await new Promise((done) => setTimeout(done, 250));
	}
	assistant.listen(assistantPort, '127.0.0.1');
	console.log(`\nMailflare fixture ready: http://127.0.0.1:${port}\n  with a stand-in for the assistant: http://127.0.0.1:${assistantPort}\n  download links on ${filesOrigin}\n  anna@example.test / admin@example.test / ben@links.example.test (sends), password: ${password}\n  ${messages.length} messages. Stop with Ctrl-C.\n`);
	await once(preview, 'exit');
} finally {
	stop();
}
