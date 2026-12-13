import assert from 'node:assert/strict';
import test, {after} from 'node:test';
import {build} from 'esbuild';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const dir = mkdtempSync(join(process.cwd(), 'node_modules', 'mailflare-pagination-test-'));
after(() => rmSync(dir, {recursive: true, force: true}));
writeFileSync(join(dir, 'headers.mjs'), 'export async function cookies(){return {get:()=>undefined};}');
await build({stdin: {contents: `
 export {SqliteDatabase} from './server/runtime/sqlite-database';
 export {applyMigrations} from './server/runtime/migrate';
 export {createSession} from './src/lib/auth/session';
 export {GET as navigation} from './src/app/api/messages/navigation/route';
 export {POST as readAll} from './src/app/api/messages/read-all/route';
 export {GET as list} from './src/app/api/messages/route';
 export {GET as deliveries} from './src/app/api/webhooks/[id]/deliveries/route';
 export {GET as audit} from './src/app/api/audit-logs/route';
 export {GET as activity} from './src/app/api/activity/route';
`, resolveDir: process.cwd()}, outfile: join(dir, 'app.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external', tsconfig: 'tsconfig.json', alias: {'next/headers': join(dir, 'headers.mjs'), 'next/server': 'next/server.js', 'cloudflare:workers': './server/runtime/cloudflare-workers.ts'}, logLevel: 'silent'});
const app = await import(pathToFileURL(join(dir, 'app.mjs')).href);


async function fixture(t) {
	const DB = new app.SqliteDatabase(':memory:');
	await app.applyMigrations(DB, join(process.cwd(), 'drizzle/migrations'));
	// Match Cloudflare D1's binding limit rather than SQLite's larger local default.
	const prepare = DB.prepare.bind(DB);
	DB.prepare = (sql) => {
		const statement = prepare(sql), bind = statement.bind.bind(statement);
		statement.bind = (...values) => { assert(values.length <= 100, 'D1 statement exceeds 100 bound parameters'); return bind(...values); };
		return statement;
	};
	DB.db.exec(`INSERT INTO users(id,email,password_hash,name,role,created_at) VALUES ('owner','owner@example.test','hash','Owner','user',1),('other','other@example.test','hash','Other','user',1),('reader','reader@example.test','hash','Reader','user',1);
	INSERT INTO domains(id,user_id,hostname,zone_id,status,created_at) VALUES ('domain','owner','example.test','zone','active',1);
	INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES ('box','owner','domain','owner','personal',1),('private','other','domain','private','personal',1),('shared','owner','domain','shared','shared',1);
	INSERT INTO mailbox_access(id,user_id,mailbox_id,permission,created_at) VALUES ('access','reader','shared','read_only',1);
	INSERT INTO folders(id,user_id,mailbox_id,name,created_at) VALUES ('label','owner','box','Work',1);`);
	const insert = DB.db.prepare(`INSERT INTO messages(id,user_id,mailbox_id,direction,from_addr,to_addr,subject,snippet,text_body,html_body,raw_r2_key,status,category,read,created_at) VALUES (?,?,?,'inbound','Sender <sender@example.test>','owner@example.test',?,'Short','Long body','<p>Long body</p>','raw/key',?,'primary',0,?)`);
	const add = (id, {mailbox = 'box', status = 'received', subject = 'Note'} = {}) => insert.run(id, mailbox === 'private' ? 'other' : 'owner', mailbox, subject, status, 100);
	const env = {DB, MAILFLARE_RUNTIME: 'node'};
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { DB.db.close(); delete globalThis.__mailflareNodeEnv; });
	const tokens = {};
	for (const id of ['owner', 'other']) tokens[id] = await app.createSession(env, id);
	return {DB, add, tokens};
}

test('web list pages 100 enriched rows under the D1 cap, including many mailbox grants and equal timestamps', async t => {
	const { DB, add, tokens } = await fixture(t);
	const get = params => app.list(new Request('https://mailflare.test/api/messages?' + new URLSearchParams(params), {
		headers: { Authorization: 'Bearer ' + tokens.owner },
	}));
	for (const params of [{limit: -1}, {limit: 0}, {limit: 'NaN'}, {offset: '1.2'}, {offset: -1}, {cursor: 'bad'}])
		assert.equal((await get(params)).status, 400);
	const mailbox = DB.db.prepare("INSERT INTO mailboxes(id,user_id,domain_id,local_part,type,created_at) VALUES (?,'owner','domain',?,'personal',1)");
	for (let i = 0; i < 105; i++) mailbox.run('box' + i, 'box' + i);
	for (let i = 0; i < 103; i++) add('m' + String(i).padStart(3, '0'));
	add('secret', {mailbox: 'private'});
	DB.db.exec(`UPDATE messages SET thread_id = id, created_at = 100;
		UPDATE messages SET thread_id = 'm102' WHERE id = 'm000';
		INSERT INTO message_labels(message_id,folder_id) VALUES ('m102','label');
		INSERT INTO message_attachments(id,message_id,filename,content_type,size,r2_key,disposition,created_at)
			VALUES ('a1','m102','file.pdf','application/pdf',10,'key','attachment',1);`);
	for (const group of ['thread', 'none']) {
		const params = {limit: 999, status: 'received', group};
		const first = await (await get(params)).json();
		assert.equal(first.limit, 100);
		assert.equal(first.messages.length, 100);
		assert.equal(first.total, group === 'thread' ? 102 : 103);
		assert.equal(first.messages[0].id, 'm102');
		assert.equal(first.messages[0].threadCount, 2);
		assert.equal(first.messages[0].labels[0].id, 'label');
		assert.equal(first.messages[0].attachmentCount, 1);
		assert.ok(first.nextCursor);
		const offset = await (await get({...params, offset: 100})).json();
		add('new');
		const next = await (await get({...params, offset: 100, cursor: first.nextCursor})).json();
		assert.deepEqual(next.messages, offset.messages);
		assert.deepEqual(next.messages.map(m => m.id), group === 'thread' ? ['m002', 'm001'] : ['m002', 'm001', 'm000']);
		assert.equal(next.nextCursor, null);
		DB.db.exec("DELETE FROM messages WHERE id = 'new'");
	}
	const headers = { Authorization: 'Bearer ' + tokens.owner, 'Content-Type': 'application/json' };
	const nav = await app.navigation(new Request('https://mailflare.test/api/messages/navigation?folder=inbox&messageId=m102', {headers}));
	assert.equal((await nav.json()).navigation.total, 103);
	const marked = await app.readAll(new Request('https://mailflare.test/api/messages/read-all', {
		method: 'POST', headers, body: JSON.stringify({folder: 'inbox'}),
	}));
	assert.equal((await marked.json()).messageIds.length, 103);
	DB.db.exec(`UPDATE messages SET status = 'queued', direction = 'outbound';
		INSERT INTO outbound_jobs(id,user_id,message_id,status,payload,scheduled_at,created_at,updated_at)
			SELECT 'job-' || id, user_id, id, 'queued', '{}', 4102444800, 1, 1 FROM messages;`);
	const scheduled = await (await get({limit: 100, scheduled: true})).json();
	assert.equal(scheduled.messages.length, 100);
	assert.ok(scheduled.messages.every(row => row.deliveryStatus === 'queued'));
});

test('webhook status is applied before the page, with a stable order for equal timestamps', async t => {
	const { DB, tokens } = await fixture(t);
	DB.db.exec(`UPDATE users SET role = 'admin', is_primary_admin = 1 WHERE id = 'owner';
		INSERT INTO webhooks(id,user_id,url,secret,events,created_at) VALUES ('hook','owner','https://example.test/','secret','[]',1);
		INSERT INTO webhook_deliveries(id,webhook_id,event_type,payload,status,created_at) VALUES
			('a','hook','test','{}','failed',1),
			('b','hook','test','{}','failed',1),
			('c','hook','test','{}','delivered',2);`);
	const request = query => new Request('https://mailflare.test/api/webhooks/hook/deliveries?' + query, {
		headers: { Authorization: 'Bearer ' + tokens.owner },
	});
	const get = query => app.deliveries(request(query), {params: Promise.resolve({id: 'hook'})});
	for (const [offset, expected] of [[0, 'b'], [1, 'a']]) {
		const response = await get('status=failed&limit=1&offset=' + offset);
		assert.equal(response.status, 200);
		assert.deepEqual((await response.json()).deliveries.map(row => row.id), [expected]);
	}
	assert.equal((await get('limit=-1')).status, 400);
	for (const route of [app.activity, app.audit]) {
		assert.equal((await route(request('limit=-1'))).status, 400);
		assert.equal((await route(request('offset=1.5'))).status, 400);
	}
});

test('indexed inbox pages hydrate 100 conversations in one contact lookup and retain the page boundary', async t => {
	const { DB, add, tokens } = await fixture(t);
	for (let i=0; i<102; i++) add('m'+String(i).padStart(3,'0'));
	DB.db.exec(`UPDATE messages SET from_addr=id || '@example.test', to_addr=id || '@owner.test', thread_id=id;
		UPDATE messages SET thread_id='m101' WHERE id='m001'`);
	const queries = [], prepare = DB.prepare.bind(DB);
	DB.prepare = sql => { queries.push(sql); return prepare(sql); };
	const get = async (token, cursor) => {
		const params = new URLSearchParams({ mailboxId:'box', direction:'inbound', status:'received', category:'primary', group:'thread', limit:'100' });
		if (cursor) params.set('cursor', cursor);
		return app.list(new Request('https://mailflare.test/api/messages?'+params, { headers:{ Authorization:'Bearer '+token } }));
	};
	const first = await (await get(tokens.owner)).json();
	assert.equal(first.total,101);
	assert.equal(first.messages.length,100);
	assert.equal(first.messages[0].threadCount,2);
	assert.equal(queries.filter(sql=>sql.includes('from "contacts"')).length,1);
	assert.ok(queries.some(sql=>sql.includes('mail_inbox_heads')));
	assert.equal((await get(tokens.other,first.nextCursor)).status,404);
	add('top');
	const next = await (await get(tokens.owner,first.nextCursor)).json();
	assert.deepEqual(next.messages.map(m=>m.id),['m000']);
	assert.equal(next.total,102);
});
