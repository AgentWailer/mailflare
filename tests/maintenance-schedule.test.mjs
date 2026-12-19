import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = process.cwd();
const dir = mkdtempSync(join(root, 'node_modules', 'maintenance-'));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({
	stdin: { contents: `
		export { SqliteDatabase } from './server/runtime/sqlite-database';
		export { applyMigrations } from './server/runtime/migrate';
		export { startScheduler } from './server/runtime/scheduler';
		export { workerTasks, nodeTasks, runMaintenanceTask } from './src/lib/maintenance/schedule';
	`, resolveDir: root },
	outfile: join(dir, 'entry.mjs'), bundle: true, format: 'esm', platform: 'node', packages: 'external',
	alias: { 'cloudflare:workers': './server/runtime/cloudflare-workers.ts', 'next/headers': 'next/headers.js', 'next/server': 'next/server.js' },
});
const app = await import(pathToFileURL(join(dir, 'entry.mjs')).href);
const at = (hours, minutes, day = 1) => new Date(Date.UTC(2026, 11, day, hours, minutes));
const cron = '*/5 * * * *';

test('02:00 UTC triggers share no work and both runtimes stagger daily maintenance', () => {
	const recurring = app.workerTasks(cron, at(1, 55));
	assert.ok(recurring.includes('recoverOutboundJobs'));
	assert.equal(new Set(recurring).size, 10);
	assert.deepEqual(app.workerTasks(cron, at(2, 0)), recurring);
	assert.deepEqual(app.workerTasks('0 2 * * *', at(2, 0)), ['runScheduledDatabaseBackup']);
	const lastRun = new Map();
	const daily = ['runScheduledDatabaseBackup', 'runDriveTrashRetention', 'pruneMailChanges', 'refreshPlannerStatistics', 'runSharedLinkRetention'];
	for (let minute = 0; minute < 60; minute++) {
		const now = at(2, minute);
		const expected = daily[minute / 10];
		assert.deepEqual(app.nodeTasks(now, lastRun), expected ? [...recurring, expected] : recurring);
		if (minute % 5 === 0 && minute > 0) {
			assert.deepEqual(app.workerTasks(cron, now), expected ? [...recurring, expected] : recurring);
		}
	}
	assert.deepEqual(app.workerTasks(cron, at(14, 0)), [...recurring, 'sweepOrphanedRawMail']);
	assert.deepEqual(app.nodeTasks(at(14, 2), lastRun), [...recurring, 'sweepOrphanedRawMail']);
	assert.deepEqual(app.nodeTasks(at(14, 3), lastRun), recurring);
	assert.deepEqual(app.nodeTasks(at(2, 40, 2), lastRun), [...recurring, daily[0]]);
	assert.deepEqual(app.nodeTasks(at(2, 41, 2), lastRun), [...recurring, daily[1]]);
});

test('Node startup requeues stale due mail after losing queue timers and preserves uncertain delivery', async t => {
	const DB = new app.SqliteDatabase(':memory:');
	t.after(() => DB.db.close());
	await app.applyMigrations(DB, join(root, 'drizzle/migrations'));
	DB.db.exec(`
		INSERT INTO users(id,email,password_hash,name,created_at) VALUES('u','u@example.test','x','Owner',1);
		INSERT INTO messages(id,user_id,direction,from_addr,to_addr,status,created_at)
			VALUES('mail','u','outbound','u@example.test','t@example.test','queued',1);
		INSERT INTO outbound_jobs(id,user_id,message_id,status,payload,scheduled_at,created_at,updated_at)
			VALUES('due','u','mail','queued','{}',1,1,1),('uncertain','u',NULL,'sending','{}',1,1,1);
	`);
	const queued = [];
	const stop = app.startScheduler({ DB, OUTBOUND_QUEUE: { send: async body => queued.push(body) } });
	t.after(stop);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(queued.map(body => [body.kind, body.jobId]), [['email.scheduled', 'due']]);
	assert.equal(DB.db.prepare("SELECT status FROM outbound_jobs WHERE id='uncertain'").get().status, 'unknown');
});

test('maintenance errors omit private details and include timing', async t => {
	const logs = t.mock.method(console, 'error', () => {});
	const DB = { prepare() { throw new RangeError('private mailbox'); } };
	await assert.rejects(app.runMaintenanceTask('pruneMailChanges', { DB }, new Date()), /^Error: Maintenance failed: pruneMailChanges$/);
	const [[, details]] = logs.mock.calls.map(call => call.arguments);
	assert.deepEqual(details, { task: 'pruneMailChanges', durationMs: details.durationMs, error: 'RangeError' });
	assert.ok(details.durationMs >= 0);
});
