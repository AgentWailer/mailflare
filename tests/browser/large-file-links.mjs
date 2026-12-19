import { readProductionCss } from './helpers/production-css.mjs';
// Large files as download links, in the real composer and sent-view card with production CSS. The upload,
// draft, send and link routes are answered here with synthetic data; nothing is uploaded or sent for real.
// The files host itself (page, download, ended link) is covered by tests/files-host.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, openSync, ftruncateSync, closeSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { build } from 'esbuild';
const { chromium } = await import(process.env.MAILFLARE_PLAYWRIGHT_MODULE || 'playwright');

const root = process.cwd(), dir = mkdtempSync(join(root, 'node_modules', 'mailflare-large-files-browser-'));
const write = (name, content) => writeFileSync(join(dir, name), content);
write('navigation.ts', `export const useRouter=()=>({push:()=>{},replace:()=>{}});`);
write('mailbox.ts', `const mailbox={id:'box',domainId:'domain',localPart:'steffen',hostname:'lumen.test',displayName:'Steffen Beispiel',signature:'',senderAddresses:['steffen@lumen.test']};export const useSelectedMailbox=()=>({selectedMailbox:mailbox,mailboxes:[mailbox],setSelectedMailbox:()=>{}});`);
write('entry.tsx', `import React from 'react';import {createRoot} from 'react-dom/client';
import {ComposeForm} from '@/components/compose/compose-form';
import {SharedLinkFiles} from '@/components/messages/shared-link-files';
import {ConfirmDialogHost} from '@/components/confirm-dialog';
import {LanguageProvider} from '@/components/language-provider';
import de from '../../public/locales/de.json';
const params=new URLSearchParams(location.search);if(params.has('dark'))document.documentElement.classList.add('dark');
// Closing unmounts the composer, as the floating composer does.
function Composer(){const [open,setOpen]=React.useState(true);return open?<ComposeForm mode="popup" onClose={()=>{(window as any).__closed=true;setOpen(false);}}/>:null;}
createRoot(document.getElementById('root')!).render(<LanguageProvider initialLocale="de" initialMessages={de}>{params.has('sent')
	? <div style={{padding:16}}><SharedLinkFiles messageId="sent-1" sharedLink={(window as any).__sharedLink}/><ConfirmDialogHost/></div>
	: <Composer/>}</LanguageProvider>);`);
const de = JSON.parse(readFileSync(join(root, 'public/locales/de.json'), 'utf8'));
const MiB = 1024 * 1024, PART = 16 * MiB, VIDEO = 60_000_000, SECOND = 20_000_000;
// Sparse files on disk: Playwright refuses in-memory buffers over 50 MB.
const sparse = (name, size) => { const path = join(dir, name); const fd = openSync(path, 'w'); ftruncateSync(fd, size); closeSync(fd); return path; };
const videoPath = sparse('Urlaub.mov', VIDEO), secondPath = sparse('Rohschnitt.mov', SECOND);
const previewPath = sparse('Vorschau.mov', 9_000_000), cutPath = sparse('Schnitt.mov', 10_000_000), farewellPath = sparse('Abschied.mov', 12_000_000);
const draftCutPath = sparse('Entwurf.mov', 9_500_000);
const finishedPath = sparse('Fertig.mov', 9_200_000), eveningPath = sparse('Abend.mov', 9_300_000);
const field = (body, name) => body.match(new RegExp(`name="${name}"\\r\\n\\r\\n([\\s\\S]*?)\\r\\n--`))?.[1];
const directory = [{ email: 'maya.chen@lumen.test', name: 'Maya Chen', sends: 9, lastSentAt: 5, lastSeenAt: 5, source: 'outbound' }];

let browser, server;
try {
	await build({ entryPoints: [join(dir, 'entry.tsx')], outfile: join(dir, 'fixture.js'), bundle: true, format: 'esm', jsx: 'automatic', tsconfig: join(root, 'tsconfig.json'),
		alias: { '@': join(root, 'src'), '@/components/mailbox-provider': join(dir, 'mailbox.ts'), 'next/navigation': join(dir, 'navigation.ts') }, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent' });
	const assets = {
		'/': Buffer.from('<!doctype html><html lang="de"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"></head><body style="margin:0;background:#f6f8fc"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>'),
		'/fixture.js': readFileSync(join(dir, 'fixture.js')), '/fixture.css': readProductionCss(),
	};
	server = createServer((req, res) => { const path = new URL(req.url, 'http://localhost').pathname; res.writeHead(assets[path] ? 200 : 404, { 'Content-Type': path.endsWith('.js') ? 'application/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html' }); res.end(assets[path] || 'Not found'); });
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const origin = 'http://127.0.0.1:' + server.address().port;
	browser = await chromium.launch({ headless: true, executablePath: process.env.MAILFLARE_CHROMIUM_EXECUTABLE, args: ['--no-sandbox'] });

	const configs = [{ width: 1440, height: 900, touch: false }, { width: 390, height: 844, touch: true }, { width: 1440, height: 900, touch: false, dark: true }]
		.filter(config => !process.env.LARGE_FILES_VIEWPORT_WIDTH || config.width === Number(process.env.LARGE_FILES_VIEWPORT_WIDTH));
	for (const config of configs) {
		const { width, height, touch, dark } = config;
		const tag = `${width}${dark ? '-dark' : ''}`;
		const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, permissions: ['clipboard-read', 'clipboard-write'] });
		const page = await context.newPage();
		page.setDefaultTimeout(15000);
		const errors = [];
		page.on('pageerror', error => errors.push(error.message));
		// What the composer asked the server, and the switches that hold or fail a part.
		const calls = { draftCreates: 0, starts: [], puts: [], completes: [], deletes: [], attachmentDeletes: [], sends: [], linkEnds: 0, fileReads: [] };
		// Server upload ids by file name, and the uploads whose complete already turned them into attachments.
		const idOf = new Map(), completed = new Set();
		const held = new Map();
		const holds = new Set(), failOnce = new Set(), failStart = new Set(), failAttachment = new Set(), completeLost = new Set();
		const uploads = new Map();
		let nextUpload = 1;
		await page.route('**/api/**', async route => {
			const request = route.request(), url = new URL(request.url()), path = url.pathname, method = request.method();
			const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
			if (path === '/api/attachment-policy') return json({ maxMb: 25, cloudThresholdBytes: 3_000_000, linksEnabled: true, linkFileMaxBytes: 5_000_000_000, linkMessageMaxBytes: 10_000_000_000, uploadThresholdBytes: 8_000_000 });
			if (path === '/api/templates') return json({ templates: [] });
			if (path === '/api/compose/recipients') return json({ recipients: directory });
			if (path === '/api/drafts' && method === 'POST') { calls.draftCreates += 1; return json({ draft: { id: 'draft' } }); }
			if (path === '/api/drafts/draft' && method === 'PATCH') return json({ draft: { id: 'draft' } });
			if (path === '/api/drafts/draft' && method === 'DELETE') return json({ ok: true });
			// Read back after a lost complete answer: the draft lists the uploads whose complete went through.
			if (path === '/api/drafts/draft' && method === 'GET' && holds.has('draft:get')) {
				await new Promise(resolve => held.set('draft:get', resolve));
				const attachments = [...completed].map(id => uploads.get(id)).filter(Boolean)
					.map(upload => ({ id: upload.id, messageId: 'draft', filename: upload.name, size: upload.size, type: 'video/quicktime', disposition: 'attachment', contentId: null }));
				return json({ draft: { id: 'draft', attachments } }).catch(() => {});
			}
			if (path === '/api/drafts/draft/uploads' && method === 'POST') {
				const body = request.postDataJSON();
				calls.starts.push(body);
				if (holds.has('start:' + body.name)) await new Promise(resolve => held.set('start:' + body.name, resolve));
				if (failStart.delete(body.name)) return json({ error: 'Synthetic start failure' }, 500);
				// The same file picked again continues where it stopped, as the server does by fingerprint.
				const known = [...uploads.values()].find(item => item.fingerprint === body.fingerprint);
				if (known) return json({ id: known.id, partSize: PART, parts: Math.ceil(body.size / PART), uploaded: [...known.parts].sort(), resumed: true });
				const id = 'att_up' + nextUpload++;
				uploads.set(id, { id, fingerprint: body.fingerprint, size: body.size, name: body.name, parts: new Set() });
				idOf.set(body.name, id);
				return json({ id, partSize: PART, parts: Math.ceil(body.size / PART), uploaded: [] });
			}
			const part = path.match(/^\/api\/drafts\/draft\/uploads\/(att_up\d+)$/);
			if (part) {
				const upload = uploads.get(part[1]);
				if (method === 'PUT') {
					const number = Number(url.searchParams.get('part'));
					const key = `${part[1]}:${number}`;
					calls.puts.push({ id: part[1], part: number, bytes: request.postDataBuffer()?.length ?? 0 });
					const named = `part:${upload.name}:${number}`;
					if (failOnce.delete(key) || failOnce.delete(named)) return json({ error: 'Upload not found' }, 404);
					if (holds.has(key)) await new Promise(resolve => held.set(key, resolve));
					else if (holds.has(named)) await new Promise(resolve => held.set(named, resolve));
					upload.parts.add(number);
					return json({ partNumber: number, etag: 'etag-' + number }).catch(() => {});
				}
				if (method === 'POST') {
					calls.completes.push(part[1]); completed.add(part[1]);
					if (holds.has('complete:' + upload.name)) await new Promise(resolve => held.set('complete:' + upload.name, resolve));
					// The file is on the draft, but the answer is lost on the way back.
					if (completeLost.delete(upload.name)) return json({ error: 'Upload not found' }, 404).catch(() => {});
					return json({ attachment: { id: upload.id, messageId: 'draft', filename: upload.name, size: upload.size, type: 'video/quicktime', disposition: 'attachment', contentId: null } }).catch(() => {});
				}
				// An upload that became an attachment is no longer an upload, as on the server.
				if (method === 'DELETE') {
					calls.deletes.push(part[1]);
					if (holds.has('delete:' + upload?.name)) await new Promise(resolve => held.set('delete:' + upload.name, resolve));
					if (completed.has(part[1])) return json({ error: 'Upload not found' }, 404);
					uploads.delete(part[1]);
					return json({ ok: true });
				}
			}
			const attachment = path.match(/^\/api\/drafts\/draft\/attachments\/(att_up\d+)$/);
			if (attachment && method === 'DELETE') {
				calls.attachmentDeletes.push(attachment[1]);
				const name = uploads.get(attachment[1])?.name;
				if (holds.has('attachment:' + name)) await new Promise(resolve => held.set('attachment:' + name, resolve));
				if (failAttachment.delete(name)) return json({ error: 'Synthetic failure' }, 500).catch(() => {});
				return json({ ok: true }).catch(() => {});
			}
			if (path === '/api/send') {
				const body = request.postData() ?? '';
				calls.sends.push({ to: field(body, 'to'), draftId: field(body, 'draftId'), linkExpiryDays: field(body, 'linkExpiryDays') });
				return json({ messageId: 'sent-1' });
			}
			// Any read of a stored file: a preview, an open, a download.
			if (/^\/api\/messages\/[^/]+\/attachments\//.test(path)) { calls.fileReads.push(path + url.search); return route.fulfill({ status: 200, contentType: 'text/plain', body: 'synthetic' }); }
			if (path === '/api/messages/sent-1/shared-link' && method === 'DELETE') {
				calls.linkEnds += 1;
				return json({ ok: true, sharedLink: { revokedAt: new Date().toISOString() } });
			}
			return json({});
		});
		const release = key => { const resolve = held.get(key); held.delete(key); holds.delete(key); resolve?.(); };
		const until = async (predicate, message) => { const end = Date.now() + 15000; while (!predicate()) { if (Date.now() > end) throw new Error(`${tag}: ${message}`); await page.waitForTimeout(25); } };

		await page.goto(origin + '/' + (dark ? '?dark=1' : ''));
		const form = page.locator('form');
		const editor = form.getByRole('textbox', { name: de['editor.messageBody'], exact: true });
		await editor.waitFor();
		const send = form.getByRole('button', { name: de['compose.send'], exact: true });
		const fileInput = form.locator('input[type="file"]');
		const chip = name => form.locator('[data-large-upload]').filter({ hasText: name });
		const expiry = form.getByRole('combobox', { name: de['compose.linkExpiry.label'], exact: true });

		// 1. A 60 MB file in an empty composer: the draft is created once, then the parts go one at a time.
		holds.add('att_up1:2');
		failOnce.add('att_up1:3');
		await fileInput.setInputFiles(videoPath);
		await until(() => held.has('att_up1:2'), 'second part was not sent');
		assert.equal(calls.draftCreates, 1, `${tag}: the upload waits for one draft, created by autosave`);
		assert.equal(calls.starts[0].fingerprint, `Urlaub.mov:${VIDEO}:${calls.starts[0].fingerprint.split(':')[2]}`);
		assert.equal(calls.starts[0].size, VIDEO);
		const bar = chip('Urlaub.mov').getByRole('progressbar');
		const progress = Number(await bar.getAttribute('aria-valuenow'));
		assert(progress >= 27 && progress < 100, `${tag}: progress after one of four parts is ${progress}`);
		assert.match(await chip('Urlaub.mov').innerText(), /Wird hochgeladen, \d+ %/);
		assert.equal(await send.isDisabled(), true, `${tag}: Send waits for the upload`);
		await form.getByText(de['compose.upload.waiting'].replace('{name}', 'Urlaub.mov'), { exact: true }).waitFor();
		assert.equal(await expiry.isVisible(), true, `${tag}: an uploading file goes as a link`);
		assert.equal(await expiry.inputValue(), '30', `${tag}: 30 days by default`);
		await page.screenshot({ path: `/tmp/mailflare-large-upload-${tag}.png` });

		// 2. A part the server lost fails the upload (no blind retries on 404); picking the file again resumes.
		release('att_up1:2');
		await chip('Urlaub.mov').and(form.locator('[data-large-upload="failed"]')).waitFor();
		assert.equal(await send.isDisabled(), true, `${tag}: a failed upload holds Send`);
		await form.getByText(de['compose.upload.failedHold'].replace('{name}', 'Urlaub.mov'), { exact: true }).waitFor();
		const sentBefore = calls.puts.length;
		await fileInput.setInputFiles(videoPath);
		await chip('Urlaub.mov').and(form.locator('[data-large-upload="done"]')).waitFor();
		assert.equal(await form.locator('[data-large-upload]').count(), 1, `${tag}: one chip for the re-picked file`);
		assert.deepEqual(calls.puts.slice(sentBefore).map(item => item.part), [3, 4], `${tag}: resume sends only the missing parts`);
		assert.deepEqual(calls.puts.filter(item => item.id === 'att_up1').map(item => item.bytes).slice(0, 2), [PART, PART]);
		assert.equal(calls.puts.at(-1).bytes, VIDEO - 3 * PART, `${tag}: the last part is the remainder`);
		assert.deepEqual(calls.completes, ['att_up1']);
		assert.equal(calls.draftCreates, 1, `${tag}: no second draft`);

		// 3. Cancelling a running upload discards it on the server; the chip, and Send, wait until the server answered.
		holds.add('att_up2:1');
		holds.add('delete:Rohschnitt.mov');
		await fileInput.setInputFiles(secondPath);
		await until(() => held.has('att_up2:1'), 'second file did not start');
		assert.equal(await send.isDisabled(), true);
		await chip('Rohschnitt.mov').getByRole('button', { name: de['compose.upload.cancel'], exact: true }).click();
		await until(() => held.has('delete:Rohschnitt.mov'), 'cancel did not delete the upload');
		await chip('Rohschnitt.mov').and(form.locator('[data-large-upload="removing"]')).waitFor();
		assert.match(await chip('Rohschnitt.mov').innerText(), new RegExp(de['compose.upload.removing']));
		assert.equal(await send.isDisabled(), true, `${tag}: Send waits until the cancelled upload is discarded`);
		release('delete:Rohschnitt.mov');
		await chip('Rohschnitt.mov').waitFor({ state: 'detached' });
		release('att_up2:1');
		assert.equal(await send.isDisabled(), false);
		assert.deepEqual(calls.attachmentDeletes, [], `${tag}: a plain upload is discarded as an upload`);

		// 3b. Cancelled before the start request answered: once it answers, the upload it created is discarded.
		holds.add('start:Vorschau.mov');
		await fileInput.setInputFiles(previewPath);
		await until(() => held.has('start:Vorschau.mov'), 'third file did not start');
		await chip('Vorschau.mov').getByRole('button', { name: de['compose.upload.cancel'], exact: true }).click();
		await chip('Vorschau.mov').and(form.locator('[data-large-upload="removing"]')).waitFor();
		assert.equal(await send.isDisabled(), true, `${tag}: Send waits for the start to answer and the upload to go`);
		release('start:Vorschau.mov');
		await until(() => idOf.has('Vorschau.mov') && calls.deletes.includes(idOf.get('Vorschau.mov')), 'the late upload was not discarded');
		await chip('Vorschau.mov').waitFor({ state: 'detached' });

		// 3c. Cancelled while complete was under way: the upload is gone (404), so the attachment it became goes.
		holds.add('complete:Schnitt.mov');
		await fileInput.setInputFiles(cutPath);
		await until(() => held.has('complete:Schnitt.mov'), 'complete was not sent');
		await chip('Schnitt.mov').getByRole('button', { name: de['compose.upload.cancel'], exact: true }).click();
		await until(() => calls.attachmentDeletes.includes(idOf.get('Schnitt.mov')), 'the completed upload stayed on the draft');
		assert(calls.deletes.includes(idOf.get('Schnitt.mov')), `${tag}: the upload DELETE came first`);
		release('complete:Schnitt.mov');
		await chip('Schnitt.mov').waitFor({ state: 'detached' });
		assert.equal(await send.isDisabled(), false);

		// 3d. A retry whose start fails still discards, on removal, the upload the first attempt left on the server.
		failOnce.add('part:Entwurf.mov:1');
		await fileInput.setInputFiles(draftCutPath);
		await chip('Entwurf.mov').and(form.locator('[data-large-upload="failed"]')).waitFor();
		const leftOver = idOf.get('Entwurf.mov');
		failStart.add('Entwurf.mov');
		const startsBefore = calls.starts.length;
		await chip('Entwurf.mov').getByRole('button', { name: de['message.retry'], exact: true }).click();
		await until(() => calls.starts.length > startsBefore && !failStart.has('Entwurf.mov'), 'the retry did not start');
		await chip('Entwurf.mov').and(form.locator('[data-large-upload="failed"]')).waitFor();
		assert.equal(await send.isDisabled(), true, `${tag}: still failed, still held`);
		await chip('Entwurf.mov').getByRole('button', { name: de['compose.removeAttachment'], exact: true }).click();
		await until(() => calls.deletes.includes(leftOver), 'the first attempt\'s upload was not discarded');
		await chip('Entwurf.mov').waitFor({ state: 'detached' });
		assert.equal(await send.isDisabled(), false);

		// 3e. Removing a finished upload: the chip turns "removing" and holds Send before the DELETE goes; a refused
		// DELETE gives the chip back as it was; a double click sends one DELETE.
		await fileInput.setInputFiles(finishedPath);
		const finishedChip = chip('Fertig.mov');
		await finishedChip.and(form.locator('[data-large-upload="done"]')).waitFor();
		const finished = idOf.get('Fertig.mov');
		const removeFinished = () => finishedChip.getByRole('button', { name: de['compose.removeAttachment'], exact: true });
		holds.add('attachment:Fertig.mov');
		failAttachment.add('Fertig.mov');
		await removeFinished().click();
		await until(() => held.has('attachment:Fertig.mov'), 'the finished file was not removed');
		await finishedChip.and(form.locator('[data-large-upload="removing"]')).waitFor();
		assert.equal(await send.isDisabled(), true, `${tag}: Send waits while a finished file is taken off the draft`);
		release('attachment:Fertig.mov');
		await finishedChip.and(form.locator('[data-large-upload="done"]')).waitFor();
		await page.getByText(de['compose.error.removeAttachment'], { exact: true }).first().waitFor();
		assert.equal(await send.isDisabled(), false, `${tag}: a refused removal leaves the finished file as it was`);
		holds.add('attachment:Fertig.mov');
		const deletesBefore = calls.attachmentDeletes.filter(item => item === finished).length;
		await removeFinished().evaluate(button => { button.click(); button.click(); });
		await until(() => held.has('attachment:Fertig.mov'), 'the second removal did not start');
		await finishedChip.and(form.locator('[data-large-upload="removing"]')).waitFor();
		assert.equal(await send.isDisabled(), true);
		release('attachment:Fertig.mov');
		await finishedChip.waitFor({ state: 'detached' });
		assert.equal(calls.attachmentDeletes.filter(item => item === finished).length - deletesBefore, 1, `${tag}: a double click sends one DELETE`);
		assert.equal(await send.isDisabled(), false);

		// 3f. Cancelled while the draft is read back after a lost complete answer: the late answer does not turn the
		// chip "done" again; it stays "removing", and holds Send, until the attachment is gone.
		completeLost.add('Abend.mov');
		holds.add('draft:get');
		holds.add('attachment:Abend.mov');
		await fileInput.setInputFiles(eveningPath);
		await until(() => held.has('draft:get'), 'the draft was not read back');
		await chip('Abend.mov').getByRole('button', { name: de['compose.upload.cancel'], exact: true }).click();
		await until(() => held.has('attachment:Abend.mov'), 'the completed upload was not removed from the draft');
		assert(calls.deletes.includes(idOf.get('Abend.mov')), `${tag}: the upload DELETE came first`);
		release('draft:get');
		await page.waitForTimeout(300);
		assert.equal(await chip('Abend.mov').getAttribute('data-large-upload'), 'removing', `${tag}: a late completion does not undo the removal`);
		assert.equal(await send.isDisabled(), true);
		release('attachment:Abend.mov');
		await chip('Abend.mov').waitFor({ state: 'detached' });
		assert.equal(await send.isDisabled(), false);

		// 4. Seven days, then send: the request carries the choice and the draft holding the file.
		await form.locator('#popup-to').fill('maya.chen@lumen.test,');
		await form.locator('#popup-subject').fill('Urlaubsvideo');
		await editor.click();
		await page.keyboard.type('Hallo Maya, hier ist das Video.');
		await expiry.selectOption('7');
		await send.click();
		await until(() => calls.sends.length === 1, 'nothing was sent');
		assert.deepEqual(calls.sends[0], { to: 'maya.chen@lumen.test', draftId: 'draft', linkExpiryDays: '7' });
		await form.locator('[data-large-upload]').first().waitFor({ state: 'detached' });
		assert.equal(await expiry.count(), 0, `${tag}: the sent message's choice is gone with it`);

		// 5. The sent message's link card: link icon, valid until the chosen day, no downloads yet, copy and end.
		const sharedLink = { url: 'https://files.lumen.test/d/token', expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), revokedAt: null, files: [{ attachmentId: 'att_up1', messageId: 'sent-1', filename: 'Urlaub.mov', type: 'video/quicktime', size: VIDEO, downloadCount: 0 },
			// Declared as text, which the viewer would otherwise preview by fetching it.
			{ attachmentId: 'att_setup', messageId: 'original-1', filename: 'Setup.exe', type: 'text/plain', size: 40_000_000, downloadCount: 0, risk: { level: 'blocked', reasons: [{ code: 'runs-code', extension: 'exe' }] } }] };
		await page.addInitScript(value => { window.__sharedLink = value; }, sharedLink);
		await page.goto(origin + '/?sent=1' + (dark ? '&dark=1' : ''));
		const card = page.locator('[data-shared-link-state]');
		await card.waitFor();
		assert.equal(await card.getAttribute('data-shared-link-state'), 'active');
		assert(await card.locator('svg.lucide-link-2, svg.lucide-link2').count() >= 1, `${tag}: link icon`);
		assert.match(await card.innerText(), /Downloadlink gültig bis/);
		assert.match(await card.innerText(), /0-mal heruntergeladen/);
		// A harmless file downloads directly; a flagged one opens the attachment viewer without a preview, whose warning
		// must be agreed to first, and downloads from the message that owns it (the original of a forward).
		assert.equal(await card.getByRole('link', { name: /Urlaub\.mov/ }).getAttribute('href'), '/api/messages/sent-1/attachments/att_up1');
		assert.equal(await card.getByRole('link', { name: /Setup\.exe/ }).count(), 0, `${tag}: no direct download of a flagged file`);
		await card.getByRole('button', { name: /Setup\.exe/ }).click();
		const viewer = page.locator('[data-attachment-viewer]');
		await viewer.locator('[role="alert"][data-attachment-risk="blocked"]').waitFor();
		const downloads = role => viewer.getByRole(role, { name: de['attachment.download'], exact: true });
		assert.equal(await downloads('link').count(), 0, `${tag}: no download before the agreement`);
		assert.ok(await downloads('button').evaluateAll(buttons => buttons.length > 0 && buttons.every(button => button.disabled)));
		await page.waitForTimeout(300);
		assert.deepEqual(calls.fileReads, [], `${tag}: nothing of the flagged file is fetched before the agreement`);
		await viewer.getByLabel(de['attachment.risk.acknowledge']).check();
		assert.deepEqual([...new Set(await downloads('link').evaluateAll(links => links.map(link => link.getAttribute('href'))))], ['/api/messages/original-1/attachments/att_setup?download=1&acknowledge=1']);
		await page.waitForTimeout(300);
		assert.deepEqual(calls.fileReads, [], `${tag}: and no preview after it either, only the download`);
		await page.keyboard.press('Escape');
		await viewer.waitFor({ state: 'detached' });
		await card.getByRole('button', { name: de['sharedLink.copy'], exact: true }).click();
		await card.getByText(de['sharedLink.copied'], { exact: true }).waitFor();
		assert.equal(await page.evaluate(() => navigator.clipboard.readText()), sharedLink.url);
		await card.getByRole('button', { name: de['sharedLink.end'], exact: true }).click();
		await page.getByRole('alertdialog').getByRole('button', { name: de['sharedLink.end'], exact: true }).click();
		await card.getByText(de['sharedLink.ended'], { exact: true }).waitFor();
		assert.equal(calls.linkEnds, 1);
		assert.equal(await card.getAttribute('data-shared-link-state'), 'ended');
		await page.screenshot({ path: `/tmp/mailflare-large-link-card-${tag}.png` });

		// 6. Closing the composer mid-upload discards the server's upload, so the kept draft can still be sent.
		await page.goto(origin + '/' + (dark ? '?dark=1' : ''));
		await editor.waitFor();
		holds.add('part:Abschied.mov:1');
		await fileInput.setInputFiles(farewellPath);
		await until(() => held.has('part:Abschied.mov:1'), 'its part was not sent');
		const farewell = idOf.get('Abschied.mov');
		await form.getByRole('button', { name: de['compose.close'], exact: true }).click();
		await form.waitFor({ state: 'detached' });
		await until(() => calls.deletes.includes(farewell), 'closing did not discard the upload');
		release('part:Abschied.mov:1');

		assert.deepEqual(errors, [], `${tag}: page errors`);
		console.log(JSON.stringify({ ...config, draftOnce: true, progress, sendHeld: true, failedHolds: true, resumed: true, cancelDeletes: true, cancelHoldsSend: true, cancelBeforeStart: true, cancelDuringComplete: true, retryDiscardsEarlier: true, removeDoneHoldsSend: true, refusedRemoveRestores: true, doubleClickOnce: true, lateCompleteStaysRemoving: true, closeDiscards: true, expiry: 7, linkCard: true, flaggedLinkedFileWarns: true, flaggedLinkedFileNoPreview: true }));
		await context.close();
	}
} finally {
	await browser?.close();
	if (server) await new Promise(resolve => server.close(resolve));
	rmSync(dir, { recursive: true, force: true });
}
