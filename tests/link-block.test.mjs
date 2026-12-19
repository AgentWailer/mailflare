// The download block in an outgoing body (src/lib/email/link-block-utils.ts) stands above the quoted history,
// and a reply or forward (src/components/message-actions/draft-html.ts) never quotes it on: the original's link
// would otherwise reach new recipients, also after the forward's own link was ended.
import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('', { url: 'https://mail.example/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.DOMParser = dom.window.DOMParser;
globalThis.Node = dom.window.Node;
const bundle = await build({
	stdin: { contents: `
		export * from './src/lib/email/link-block-utils';
		export { buildForwardHtml, buildReplyQuoteHtml, htmlToPlainText } from './src/components/message-actions/draft-html';
		export { wrapQuotedHtml } from './src/components/compose/quoted-html';
	`, resolveDir: process.cwd() },
	bundle: true, write: false, platform: 'browser', format: 'esm', tsconfig: 'tsconfig.json', logLevel: 'silent',
});
const utils = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const URL_A = 'https://files.example.test/d/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const block = locale => utils.buildLinkBlock({ url: URL_A, files: [{ filename: 'Video.mp4', size: 60_000_000 }], expiresAt: new Date('2027-01-19T12:00:00Z'), locale });

test('the block goes above the folded quote in HTML, and at the end without one', () => {
	const quote = utils.wrapQuotedHtml('<div>On Mon, maya@partner.test wrote:</div><blockquote>Alt</blockquote>');
	const body = utils.insertLinkBlock({ html: `<p>Hier.</p>${quote}`, text: 'Hier.' }, block('en'));
	assert.ok(body.html.indexOf(URL_A) < body.html.indexOf('data-mailflare-quote'), 'block before the quote');
	assert.ok(body.html.startsWith('<p>Hier.</p><div data-mailflare-links'), body.html);
	assert.ok(body.html.endsWith(quote), 'the quote stays whole at the end');
	const plain = utils.insertLinkBlock({ html: '<p>Hier.</p>', text: 'Hier.' }, block('en'));
	assert.ok(plain.html.startsWith('<p>Hier.</p><div data-mailflare-links'));
	assert.equal(utils.insertLinkBlock({ text: 'Nur Text.' }, block('en')).html, undefined, 'a text-only message stays text-only');
});

test('the block goes above the first quoted block in text, with its "wrote:" line, and above a forwarded message', () => {
	const reply = utils.insertLinkBlock({ text: 'Danke!\n\nOn Mon, maya@partner.test wrote:\n\n> Alt\n> Zeile' }, block('en')).text;
	assert.ok(reply.startsWith('Danke!\n\n---------- Download links ----------\n'), reply);
	assert.ok(reply.endsWith('---------- End of download links ----------\n\nOn Mon, maya@partner.test wrote:\n\n> Alt\n> Zeile'), reply);
	const forward = utils.insertLinkBlock({ text: 'Zur Info.\n\n---------- Forwarded message ---------\nFrom: maya@partner.test\n\nAlt' }, block('de')).text;
	assert.ok(forward.indexOf('---------- Download-Links ----------') < forward.indexOf('Forwarded message'), forward);
	assert.ok(forward.endsWith('From: maya@partner.test\n\nAlt'));
	const plain = utils.insertLinkBlock({ text: 'Hier.' }, block('en')).text;
	assert.ok(plain.startsWith('Hier.\n\n---------- Download links ----------\nThese files can be downloaded until January 19, 2027:\n- Video.mp4 (60.0 MB)\n'), plain);
	assert.ok(plain.endsWith(`Download files: ${URL_A}\n---------- End of download links ----------`), plain);
});

test('a reply written in the iPhone app gets the block above its "schrieb:" line and the quote', () => {
	// ReplyBuilder.plainText(fromHTML:) of a reply, exactly as ios/MailflareKit's ReplyBuilderTests pins it.
	const native = 'Danke, hier ist es.\n\nAm Fr., 18. Dez. 2026, 09:30 schrieb Maya <maya@partner.test>:\n\n> Schickst du mir das Video?\n>\n> > Frühere Frage';
	const text = utils.insertLinkBlock({ text: native }, block('de')).text;
	assert.ok(text.startsWith('Danke, hier ist es.\n\n---------- Download-Links ----------\n'), text);
	assert.ok(text.endsWith('---------- Ende der Download-Links ----------\n\nAm Fr., 18. Dez. 2026, 09:30 schrieb Maya <maya@partner.test>:\n\n> Schickst du mir das Video?\n>\n> > Frühere Frage'), text);
});

test('stripping removes exactly the block, in either language, and keeps the rest', () => {
	for (const locale of ['de', 'en']) {
		const body = utils.insertLinkBlock({ html: '<p>Vorher</p>', text: 'Vorher\n\nOn Mon, a@b.test wrote:\n> Alt' }, block(locale));
		assert.equal(utils.stripLinkBlockHtml(body.html), '<p>Vorher</p>', locale);
		assert.equal(utils.stripLinkBlockText(body.text), 'Vorher\n\nOn Mon, a@b.test wrote:\n> Alt', locale);
		assert.equal(utils.stripLinkBlockText(utils.insertLinkBlock({ text: 'Vorher' }, block(locale)).text), 'Vorher', locale);
	}
	const quotedByOthers = `Antwort\n\n> Vorher\n>\n> ${block('en').text.split('\n').join('\n> ')}\n> Gruss`;
	assert.equal(utils.stripLinkBlockText(quotedByOthers), 'Antwort\n\n> Vorher\n> Gruss', 'a block another program quoted with ">" goes too');
	assert.equal(utils.stripLinkBlockText('Download files: nothing to strip'), 'Download files: nothing to strip');
	assert.equal(utils.stripLinkBlockHtml(null), null);
	assert.equal(utils.stripLinkBlockText(undefined), undefined);
});

test('a file name with line or paragraph separators or control characters keeps its block strippable', () => {
	const expiresAt = new Date('2027-01-19T12:00:00Z');
	const original = 'Vorher\n\nOn Mon, a@b.test wrote:\n> Alt';
	for (const character of ['\u2028', '\u2029', '\r', '\n', '\r\n', '\u0085', '\u000b', '\u000c', '\t', '\u0000', '\u001f', '\u007f']) {
		for (const locale of ['de', 'en']) {
			const built = utils.buildLinkBlock({ url: URL_A, files: [{ filename: `Roh${character}schnitt.mov`, size: 60_000_000 }], expiresAt, locale });
			const label = `${JSON.stringify(character)} ${locale}`;
			assert.match(built.text, /^- Roh +schnitt\.mov \(60[.,]0 MB\)$/m, `${label}: the file stays on one line`);
			const body = utils.insertLinkBlock({ html: '<p>Vorher</p>', text: original }, built);
			assert.equal(utils.stripLinkBlockText(body.text), original, label);
			assert.equal(utils.stripLinkBlockHtml(body.html), '<p>Vorher</p>', label);
		}
	}
	// A file line that still carries a separator, as another program may write it, is the block's own line too.
	for (const separator of ['\u2028', '\u2029', '\r', '\u0085']) {
		assert.equal(utils.stripLinkBlockText(`Vorher\n\n${block('en').text.replace('Video.mp4', `Video${separator}final.mp4`)}`), 'Vorher', JSON.stringify(separator));
	}
});

test('only an element carrying the exact data-mailflare-links attribute is stripped from HTML', () => {
	const lookalikes = [
		'<div class="data-mailflare-links">Keep 1</div>',
		'<div title="data-mailflare-links">Keep 2</div>',
		'<div data-mailflare-links-extra="">Keep 3</div>',
		'<div title="x data-mailflare-links=1">Keep 4</div>',
		'<div class=data-mailflare-links>Keep 5</div>',
		'<p>data-mailflare-links</p>',
	];
	for (const html of lookalikes) assert.equal(utils.stripLinkBlockHtml(`<p>A</p>${html}<p>B</p>`), `<p>A</p>${html}<p>B</p>`, html);
	assert.equal(utils.stripLinkBlockHtml(`<p>A</p>${block('en').html}<p>B</p>`), '<p>A</p><p>B</p>');
	assert.equal(utils.stripLinkBlockHtml('<p>A</p><DIV class="x" DATA-MAILFLARE-LINKS><p>Alt</p></DIV><p>B</p>'), '<p>A</p><p>B</p>', 'any letter case, without a value');
	assert.equal(utils.stripLinkBlockHtml(`<div title='a > b' data-mailflare-links=''><div>x</div><p>y</p></div><p>B</p>`), '<p>B</p>', 'a nested element and a ">" in a quoted value');
});

test('text stripping takes only a well-formed block: start, link lines, end; a later start begins it anew', () => {
	const en = block('en').text;
	const own = 'Mein Text\n---------- Download links ----------\nIch schreibe hier selbst etwas.\n---------- End of download links ----------\nEnde';
	assert.equal(utils.stripLinkBlockText(own), own, 'words of the writer between marker lines stay');
	const stray = `Hallo\n---------- Download links ----------\nmeine Zeile\n${en}\nGruss`;
	assert.equal(utils.stripLinkBlockText(stray), 'Hallo\n---------- Download links ----------\nmeine Zeile\nGruss', 'the block from the later start goes, the rest stays');
	const mixed = `Hallo\n---------- Download-Links ----------\n${en}`;
	assert.equal(utils.stripLinkBlockText(mixed), 'Hallo\n---------- Download-Links ----------', 'a start in the other language before the end');
	const noLink = en.split('\n').filter(line => !line.startsWith('Download files:')).join('\n');
	assert.equal(utils.stripLinkBlockText(noLink), noLink, 'a block without its link line is not a block');
	const de = block('de').text;
	assert.equal(utils.stripLinkBlockText(`Vorher\n\n${de}`), 'Vorher');
	assert.equal(utils.stripLinkBlockText(`Vorher\n\n${de.replace('Dateien herunterladen:', 'Download files:')}`), `Vorher\n\n${de.replace('Dateien herunterladen:', 'Download files:')}`, 'the lines belong to the language of the start line');
});

const sentMessage = { fromAddr: 'Steffen <steffen@example.test>', toAddr: 'maya@partner.test', ccAddr: null, subject: 'Video', createdAt: '2026-12-19T10:00:00.000Z' };

test('a reply or forward of a sent message with a link does not quote the block, from HTML or from text', () => {
	const sent = utils.insertLinkBlock({ html: '<p>Hier ist das Video.</p>', text: 'Hier ist das Video.' }, block('de'));
	const textOnly = utils.insertLinkBlock({ text: 'Hier ist das Video.' }, block('en'));
	const built = [
		utils.buildReplyQuoteHtml(sentMessage.fromAddr, sentMessage.createdAt, sent.text, sent.html),
		utils.buildForwardHtml(sentMessage, sent.text, sent.html),
		utils.buildReplyQuoteHtml(sentMessage.fromAddr, sentMessage.createdAt, textOnly.text, null),
		utils.buildForwardHtml(sentMessage, textOnly.text, null),
	];
	for (const html of built) {
		assert.ok(html.includes('Hier ist das Video.'), html);
		assert.ok(!html.includes('/d/AAAA'), `the original's link is not quoted: ${html}`);
		assert.ok(!/Video\.mp4|Download/.test(html), html);
		assert.ok(!utils.htmlToPlainText(html).includes('files.example.test'));
	}
});
