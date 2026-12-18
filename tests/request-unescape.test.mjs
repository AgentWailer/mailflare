import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(join(process.cwd(), 'node_modules', 'mailflare-request-tests-'));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({ entryPoints: ['src/lib/http/request.ts'], bundle: true, platform: 'node', format: 'esm', outfile: join(dir, 'request.mjs'), tsconfig: 'tsconfig.json', logLevel: 'silent' });
const { readJsonBodyUnescapingSlashes } = await import(pathToFileURL(join(dir, 'request.mjs')).href);

// Apple's JSONSerialization writes every "/" as "\/"; escaped backslashes and quotes stay as they are.
const value = { content: '/'.repeat(40) + 'x\\/y\\\\/z"q/', subject: 'é€😀 a/b', list: ['\\', '/', '\\/'] };
const wire = new TextEncoder().encode(JSON.stringify(value).replaceAll('/', '\\/'));
const held = new TextEncoder().encode(JSON.stringify(value)).byteLength;

function request(size) {
	const body = new ReadableStream({ start(controller) { for (let index = 0; index < wire.length; index += size) controller.enqueue(wire.slice(index, index + size)); controller.close(); } });
	return new Request('https://mailflare.test/api/send', { method: 'POST', body, duplex: 'half' });
}

test('the limit counts the JSON as read, wherever the stream splits an escape', async () => {
	for (let size = 1; size <= 9; size += 1) {
		assert.deepEqual(await readJsonBodyUnescapingSlashes(request(size), held), value, `split every ${size} bytes`);
		await assert.rejects(readJsonBodyUnescapingSlashes(request(size), held - 1), /too large/, `split every ${size} bytes, one byte over`);
	}
});
