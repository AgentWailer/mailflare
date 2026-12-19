// The sender's link card state: active until expiry, expired at the instant itself (the files host serves
// only while expiresAt > now), and ended whenever the sender ended it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const { outputFiles: [bundle] } = await build({
	entryPoints: ['src/components/messages/shared-link-utils.ts'], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
});
const utils = await import(`data:text/javascript;base64,${Buffer.from(bundle.text).toString('base64')}`);

const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const at = offset => new Date(NOW + offset).toISOString();

test('getSharedLinkState: active before expiry', () => {
	assert.equal(utils.getSharedLinkState({ expiresAt: at(1), revokedAt: null }, NOW), 'active');
});

test('getSharedLinkState: expired at the boundary and after', () => {
	assert.equal(utils.getSharedLinkState({ expiresAt: at(0), revokedAt: null }, NOW), 'expired', 'expiresAt == now');
	assert.equal(utils.getSharedLinkState({ expiresAt: at(-1), revokedAt: null }, NOW), 'expired');
});

test('getSharedLinkState: ended wins over expired', () => {
	assert.equal(utils.getSharedLinkState({ expiresAt: at(-60_000), revokedAt: at(-120_000) }, NOW), 'ended');
	assert.equal(utils.getSharedLinkState({ expiresAt: at(60_000), revokedAt: at(-1) }, NOW), 'ended');
});

test('linkedFileHref goes through the owning message; withoutLinkedAttachments drops linked rows', () => {
	assert.equal(utils.linkedFileHref({ attachmentId: 'video', messageId: 'sent', filename: 'v', size: 1, downloadCount: 0 }), '/api/messages/sent/attachments/video');
	const rows = [{ id: 'video' }, { id: 'note' }];
	assert.deepEqual(utils.withoutLinkedAttachments(rows, { files: [{ attachmentId: 'video' }] }).map(row => row.id), ['note']);
	assert.equal(utils.withoutLinkedAttachments(rows, undefined), rows);
});
