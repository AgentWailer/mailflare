import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { build } from 'esbuild';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const directory = mkdtempSync(join(process.cwd(), 'node_modules', 'attachment-risk-'));
after(() => rmSync(directory, { recursive: true, force: true }));
// The browser's session cookie, as `cookies()` would read it.
writeFileSync(join(directory, 'headers.mjs'), 'export async function cookies(){return {get:(name)=>name==="ep_session"&&globalThis.__testCookie?{value:globalThis.__testCookie}:undefined};}');
await build({ stdin: { contents: `
 export * from './src/lib/email/attachment-risk';
 export {SqliteDatabase} from './server/runtime/sqlite-database';
 export {applyMigrations} from './server/runtime/migrate';
 export {createSession} from './src/lib/auth/session';
 export {listMessageAttachments} from './src/lib/email/attachments';
 export {GET as attachmentRoute} from './src/app/api/messages/[messageId]/attachments/[attachmentId]/route';
 export {GET as driveAttachmentRoute} from './src/app/api/drive/attachments/[id]/content/route';
`, resolveDir: process.cwd() }, outfile: join(directory, 'app.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external', tsconfig: 'tsconfig.json', alias: { 'next/headers': join(directory, 'headers.mjs'), 'next/server': 'next/server.js', 'cloudflare:workers': './server/runtime/cloudflare-workers.ts' }, logLevel: 'silent' });
const risk = await import(pathToFileURL(join(directory, 'app.mjs')).href);

/** A ZIP with empty members: only the central directory and its end record matter to the check. */
function zip(names, { encrypted = false } = {}) {
	const entries = names.map((name) => {
		const bytes = Buffer.from(name), entry = Buffer.alloc(46 + bytes.length);
		entry.writeUInt32LE(0x02014b50, 0);
		entry.writeUInt16LE(encrypted ? 1 : 0, 8);
		entry.writeUInt16LE(bytes.length, 28);
		bytes.copy(entry, 46);
		return entry;
	});
	const body = Buffer.from('local file data');
	const directoryBytes = Buffer.concat(entries), end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(names.length, 10);
	end.writeUInt32LE(directoryBytes.length, 12);
	end.writeUInt32LE(body.length, 16);
	return new Uint8Array(Buffer.concat([body, directoryBytes, end]));
}
const level = (filename, type) => risk.assessAttachmentRisk({ filename, type }).level;

test('programs, macros and disguised names are blocked; containers and archives warn; documents pass', () => {
	for (const name of ['setup.exe', 'run.JS', 'invoice.pdf.exe', 'report.docm', 'photo.jpg.scr', 'evil‮gpj.exe', 'shortcut.lnk', 'setup.exe.', 'setup.exe ', 'budget.xlsb', 'addin.xll', 'scan.pdf.hta']) {
		assert.equal(level(name), 'blocked', name);
	}
	assert.equal(level('invoice.pdf.html'), 'blocked', 'a document name in front of a web page');
	for (const name of ['login.html', 'files.zip', 'disk.iso', 'logo.svg', 'page.mhtml', 'notes.one']) assert.equal(level(name), 'warning', name);
	assert.equal(level('download', 'application/zip'), 'warning', 'a ZIP by type only');
	for (const name of ['invoice.pdf', 'notes.txt', 'photo.jpeg', 'budget.xlsx', 'archive.2024.final.docx', 'Rechnung Nr. 12.pdf', 'pass.pkpass']) {
		assert.equal(level(name, 'application/octet-stream'), 'ok', name);
	}
	assert.equal(level('x.bin', 'application/x-msdownload'), 'blocked');
	assert.deepEqual(risk.assessAttachmentRisk({ filename: 'invoice.pdf.exe' }).reasons, [{ code: 'runs-code', extension: 'exe' }, { code: 'double-extension', extension: 'pdf' }]);
});

test('a ZIP is judged by the names in its central directory', () => {
	const check = (bytes) => {
		const end = risk.locateZipDirectory(bytes);
		return risk.inspectZipDirectory(end, bytes.subarray(end.offset, end.offset + end.size));
	};
	const found = check(zip(['docs/readme.txt', 'docs/setup.exe']));
	assert.equal(found.level, 'blocked');
	assert.deepEqual(found.reasons, [{ code: 'runs-code', extension: 'exe', inside: 'docs/setup.exe' }]);
	assert.deepEqual(check(zip(['a.txt', 'b.png', 'inner.zip'])), { level: 'ok', reasons: [] });
	assert.equal(check(zip(['a.txt'], { encrypted: true })).level, 'warning');
	const end = risk.locateZipDirectory(zip(['a.txt']));
	assert.equal(risk.inspectZipDirectory(end, null).level, 'warning', 'an unreadable directory is not trusted');
	assert.equal(risk.locateZipDirectory(new Uint8Array(100)), null, 'not a ZIP');
	assert.equal(risk.inspectZipDirectory({ entries: 5000, offset: 0, size: 10 }, null).reasons[0].code, 'archive-too-large');
});

test('merging keeps the strongest level and each reason once', () => {
	const merged = risk.mergeRisks({ level: 'warning', reasons: [{ code: 'archive' }] }, { level: 'blocked', reasons: [{ code: 'runs-code', extension: 'exe' }, { code: 'archive' }] }, { level: 'ok', reasons: [] });
	assert.deepEqual(merged, { level: 'blocked', reasons: [{ code: 'archive' }, { code: 'runs-code', extension: 'exe' }] });
});

async function fixture(t) {
	const DB = new risk.SqliteDatabase(':memory:');
	await risk.applyMigrations(DB, join(process.cwd(), 'drizzle/migrations'));
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,created_at) VALUES('owner','owner@example.test','hash','Owner',1);
	INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES('domain','owner','example.test','manual','active',1);
	INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES('box','owner','domain','owner','personal',1);
	INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,status,created_at) VALUES('m1','owner','box','inbound','a@example.test','owner@example.test','received',1);`);
	const objects = new Map(), gets = [];
	const add = (id, filename, contentType, bytes) => {
		objects.set('att/' + id, bytes);
		DB.db.prepare("INSERT INTO message_attachments(id,message_id,filename,content_type,size,disposition,r2_key,created_at) VALUES(?,?,?,?,?,'attachment',?,1)").run(id, 'm1', filename, contentType, bytes.byteLength, 'att/' + id);
	};
	const BUCKET = {
		async get(key, options) {
			const bytes = objects.get(key);
			if (!bytes) return null;
			gets.push(options?.range ?? null);
			const range = options?.range, start = range?.suffix != null ? bytes.byteLength - range.suffix : range?.offset ?? 0;
			const slice = bytes.subarray(start, range?.length != null ? start + range.length : bytes.byteLength);
			return { body: new Blob([slice]).stream(), arrayBuffer: async () => slice.slice().buffer, writeHttpMetadata() {} };
		},
	};
	const env = { DB, BUCKET, MAILFLARE_RUNTIME: 'node' };
	globalThis.__mailflareNodeEnv = env;
	const token = await risk.createSession(env, 'owner');
	t.after(() => { DB.db.close(); delete globalThis.__mailflareNodeEnv; delete globalThis.__testCookie; });
	/** The browser sends its cookie; the installed app its own header. */
	const get = (id, query, { app = false } = {}) => {
		globalThis.__testCookie = app ? undefined : token;
		return risk.attachmentRoute(new Request(`https://mailflare.test/api/messages/m1/attachments/${id}${query}`, { headers: app ? { 'X-Mailflare-Session': token } : {} }), { params: Promise.resolve({ messageId: 'm1', attachmentId: id }) });
	};
	return { add, get, env, gets, token };
}

test('the reader is told which attachments are risky without reading them', async (t) => {
	const f = await fixture(t);
	f.add('exe', 'setup.exe', 'application/octet-stream', new Uint8Array([77, 90]));
	f.add('pdf', 'invoice.pdf', 'application/pdf', new Uint8Array([37, 80]));
	const listed = await risk.listMessageAttachments(f.env, 'm1');
	assert.deepEqual(Object.fromEntries(listed.map((item) => [item.id, item.risk?.level ?? 'ok'])), { exe: 'blocked', pdf: 'ok' });
	assert.ok(!('risk' in listed.find((item) => item.id === 'pdf')), 'ordinary files carry no extra field');
	assert.equal(f.gets.length, 0);
});

test('a browser download of a flagged file needs the acknowledgement; the app and previews are not held', async (t) => {
	const f = await fixture(t);
	f.add('exe', 'invoice.pdf.exe', 'application/octet-stream', new Uint8Array([77, 90]));
	f.add('img', 'photo.png', 'image/png', new Uint8Array([137, 80, 78, 71]));
	const refused = await f.get('exe', '?download=1');
	assert.equal(refused.status, 409);
	assert.equal((await refused.json()).risk.level, 'blocked');
	// A preview of a type the browser cannot show safely is a download too.
	assert.equal((await f.get('exe', '?preview=1')).status, 409);
	const agreed = await f.get('exe', '?download=1&acknowledge=1');
	assert.equal(agreed.status, 200);
	assert.match(agreed.headers.get('Content-Disposition'), /^attachment;/);
	assert.equal((await f.get('exe', '?download=1', { app: true })).status, 200, 'the app opens files in its own viewer');
	assert.equal((await f.get('img', '?download=1')).status, 200);
});

test('a flagged file declared as a Wallet pass is not opened past the warning', async (t) => {
	const f = await fixture(t);
	f.add('fake', 'setup.exe', 'application/vnd.apple.pkpass', new Uint8Array([77, 90]));
	f.add('pass', 'boarding.pkpass', 'application/vnd.apple.pkpass', new Uint8Array([80, 75]));
	assert.equal((await f.get('fake', '?open=1')).status, 409);
	assert.equal((await f.get('fake', '?open=1&acknowledge=1')).status, 200);
	const pass = await f.get('pass', '?open=1');
	assert.equal(pass.status, 200, 'a real pass still opens in Wallet at once');
	assert.equal(pass.headers.get('Content-Type'), 'application/vnd.apple.pkpass');
});

test('an archive is checked from its directory with two range reads, and only when it matters', async (t) => {
	const f = await fixture(t);
	f.add('bad', 'documents.zip', 'application/zip', zip(['scan.pdf', 'scan.pdf.js']));
	f.add('fine', 'photos.zip', 'application/zip', zip(['a.jpg', 'b.jpg']));
	const verdict = await (await f.get('bad', '?risk=1')).json();
	assert.equal(verdict.level, 'blocked');
	assert.ok(verdict.reasons.some((reason) => reason.inside === 'scan.pdf.js'));
	const ranged = f.gets.filter(Boolean);
	assert.equal(ranged.length, 2, 'end record, then the central directory');
	assert.ok(ranged[0].suffix <= 65_557 && ranged[1].length > 0, 'never the whole archive');
	assert.equal((await f.get('fine', '?risk=1').then((response) => response.json())).level, 'warning', 'still an archive');
	f.gets.length = 0;
	assert.equal((await f.get('fine', '?download=1&acknowledge=1')).status, 200);
	assert.deepEqual(f.gets, [null], 'an acknowledged download reads only the file itself');
});

test('Drive hands out a flagged email attachment only with the acknowledgement', async (t) => {
	const f = await fixture(t);
	f.add('exe', 'setup.exe', 'application/octet-stream', new Uint8Array([77, 90]));
	const drive = (query) => {
		globalThis.__testCookie = f.token;
		return risk.driveAttachmentRoute(new Request(`https://mailflare.test/api/drive/attachments/exe/content${query}`), { params: Promise.resolve({ id: 'exe' }) });
	};
	assert.equal((await drive('?download=1')).status, 409);
	assert.equal((await drive('')).status, 409, 'not shown inline either');
	assert.equal((await drive('?download=1&acknowledge=1')).status, 200);
});
