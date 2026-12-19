// The composer's large-file planning: which files go the classic way and which are uploaded into the draft,
// how a file is cut into parts, which parts a resumed upload still needs, and when the link expiry is offered.
import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const { outputFiles: [bundle] } = await build({
	entryPoints: ['src/components/compose/large-upload-utils.ts'], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
});
const utils = await import(`data:text/javascript;base64,${Buffer.from(bundle.text).toString('base64')}`);

const MB = 1_000_000;
const MiB = 1024 * 1024;
const policy = { maxMb: 25, cloudThresholdBytes: 3 * MB, linksEnabled: true, linkFileMaxBytes: 5_000_000_000, linkMessageMaxBytes: 10_000_000_000, uploadThresholdBytes: 8 * MB };
const file = (name, size) => ({ name, size, lastModified: 1_700_000_000_000 });

test('uploadFingerprint is name, size and modification time', () => {
	assert.equal(utils.uploadFingerprint(file('film.mov', 60 * MB)), 'film.mov:60000000:1700000000000');
});

test('planParts gives the part count and the size of the last part', () => {
	assert.deepEqual(utils.planParts(60 * MB, 64 * MiB), { count: 1, lastPartSize: 60 * MB });
	assert.deepEqual(utils.planParts(64 * MiB, 64 * MiB), { count: 1, lastPartSize: 64 * MiB });
	assert.deepEqual(utils.planParts(64 * MiB + 1, 64 * MiB), { count: 2, lastPartSize: 1 });
	assert.deepEqual(utils.planParts(200 * MiB, 64 * MiB), { count: 4, lastPartSize: 8 * MiB });
	assert.deepEqual(utils.planParts(0, 64 * MiB), { count: 0, lastPartSize: 0 });
});

test('partRange covers the file without gaps or overlap', () => {
	assert.deepEqual(utils.partRange(1, 10, 25), { start: 0, end: 10 });
	assert.deepEqual(utils.partRange(3, 10, 25), { start: 20, end: 25 });
});

test('nextParts skips the parts the server already holds, in order', () => {
	assert.deepEqual(utils.nextParts(4, []), [1, 2, 3, 4]);
	assert.deepEqual(utils.nextParts(4, [1, 3]), [2, 4]);
	assert.deepEqual(utils.nextParts(4, [4, 3, 2, 1]), []);
	assert.deepEqual(utils.nextParts(2, [2, 7]), [1], 'unknown part numbers are ignored');
});

test('uploadedBytes counts what the server already holds, for resumed progress', () => {
	assert.equal(utils.uploadedBytes([1, 3], 10, 25), 15);
	assert.equal(utils.uploadedBytes([], 10, 25), 0);
});

test('a file at the threshold goes the classic way; one byte more is an upload', () => {
	assert.equal(utils.isLargeUpload(8 * MB, policy), false);
	assert.equal(utils.isLargeUpload(8 * MB + 1, policy), true);
	assert.equal(utils.isLargeUpload(60 * MB, { ...policy, linksEnabled: false }), false, 'without links nothing is uploaded');
});

test('retryDelay grows with each attempt', () => {
	assert.ok(utils.retryDelay(1) < utils.retryDelay(2));
	assert.ok(utils.retryDelay(2) < utils.retryDelay(3));
});

test('planNewFiles splits files and counts only attached ones against the attachment limits', () => {
	const added = [file('note.pdf', 2 * MB), file('film.mov', 60 * MB)];
	const plan = utils.planNewFiles(added, { attachments: [], stored: [] }, policy);
	assert.equal(plan.ok, true);
	assert.deepEqual(plan.classic.map(item => item.name), ['note.pdf']);
	assert.deepEqual(plan.large.map(item => item.name), ['film.mov']);

	// Linked references and stored files over 25 MB do not take the attached budget or count.
	const stored = [{ size: 30 * MB }, { size: 4 * MB, linked: true }, ...Array.from({ length: 8 }, () => ({ size: 1 * MB }))];
	assert.equal(utils.planNewFiles([file('a', 1 * MB), file('b', 1 * MB)], { attachments: [], stored }, policy).ok, true);
	const eleven = utils.planNewFiles([file('a', 1 * MB), file('b', 1 * MB), file('c', 1 * MB)], { attachments: [], stored }, policy);
	assert.deepEqual(eleven, { ok: false, error: { key: 'compose.error.maxAttachments' } });

	// Attached files together stay under the attachment total.
	const total = utils.planNewFiles([file('a', 8 * MB), file('b', 8 * MB)], { attachments: [file('c', 8 * MB), file('d', 2 * MB)], stored: [] }, policy);
	assert.deepEqual(total, { ok: false, error: { key: 'compose.error.totalSize', vars: { max: 25 } } });

	// An uploaded file is checked against the per-file link limit only.
	const huge = utils.planNewFiles([file('disk.img', 5_000_000_001)], { attachments: [], stored: [] }, policy);
	assert.deepEqual(huge, { ok: false, error: { key: 'compose.error.linkFileSize', vars: { max: 5 } } });
});

test('planNewFiles without links keeps the old limits and explains files over the cap', () => {
	const off = { ...policy, linksEnabled: false };
	const plan = utils.planNewFiles([file('scan.pdf', 20 * MB)], { attachments: [], stored: [] }, off);
	assert.equal(plan.ok, true);
	assert.deepEqual(plan.classic.map(item => item.name), ['scan.pdf']);
	assert.deepEqual(plan.large, []);
	assert.deepEqual(utils.planNewFiles([file('film.mov', 60 * MB)], { attachments: [], stored: [] }, off), { ok: false, error: { key: 'compose.error.linksUnavailable' } });
	// Every stored file counts, as before.
	assert.deepEqual(utils.planNewFiles([file('a', 10 * MB)], { attachments: [], stored: [{ size: 20 * MB }] }, off), { ok: false, error: { key: 'compose.error.totalSize', vars: { max: 25 } } });
	// A policy that does not know about links yet is links off.
	assert.equal(utils.planNewFiles([file('film.mov', 60 * MB)], { attachments: [], stored: [] }, { maxMb: 25, cloudThresholdBytes: 3 * MB }).ok, false);
});

test('sendsAsLink: uploads, stored files over the cap and linked references show the expiry choice', () => {
	assert.equal(utils.sendsAsLink({ uploads: [], stored: [] }, policy), false);
	assert.equal(utils.sendsAsLink({ uploads: [], stored: [{ size: 25 * MB }] }, policy), false);
	assert.equal(utils.sendsAsLink({ uploads: [], stored: [{ size: 25 * MB + 1 }] }, policy), true);
	assert.equal(utils.sendsAsLink({ uploads: [], stored: [{ size: 10, linked: true }] }, policy), true);
	assert.equal(utils.sendsAsLink({ uploads: [{ state: 'uploading' }], stored: [] }, policy), true);
	assert.equal(utils.sendsAsLink({ uploads: [{ state: 'failed' }], stored: [] }, policy), false, 'a failed upload sends nothing');
	assert.equal(utils.sendsAsLink({ uploads: [{ state: 'removing' }], stored: [] }, policy), false, 'nor does one being removed');
	assert.equal(utils.sendsAsLink({ uploads: [{ state: 'done' }], stored: [] }, { ...policy, linksEnabled: false }), false);
});

test('expiry options are 7, 30 and 90 days with 30 as default', () => {
	assert.deepEqual([...utils.LINK_EXPIRY_OPTIONS], [7, 30, 90]);
	assert.equal(utils.DEFAULT_LINK_EXPIRY, 30);
});

test('buildSendFormData carries the chosen link expiry only when given', async () => {
	const { outputFiles: [sendBundle] } = await build({
		entryPoints: ['src/components/compose/utils.ts'], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', tsconfig: 'tsconfig.json',
	});
	const { buildSendFormData } = await import(`data:text/javascript;base64,${Buffer.from(sendBundle.text).toString('base64')}`);
	const base = { attachments: [], from: 'a@example.test', to: 'b@example.test', subject: 's', text: 't' };
	assert.equal(buildSendFormData({ ...base, linkExpiryDays: 7 }).get('linkExpiryDays'), '7');
	assert.equal(buildSendFormData(base).get('linkExpiryDays'), null);
});
