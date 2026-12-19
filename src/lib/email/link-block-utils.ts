/**
 * The block put into an outgoing message whose files go as a download link. It is built on the server,
 * also in the queue where no catalogue is loaded, and goes into the mail itself, so its two languages live
 * here rather than in the interface catalogues.
 */
export type LinkLocale = "de" | "en";

export type LinkBlockFile = { filename: string; size: number };

/** `start` and `end` frame the block in the text part, so a reply or forward can leave it out of its quote. */
const COPY: Record<LinkLocale, { intro: (date: string) => string; action: string; tag: string; start: string; end: string }> = {
	de: {
		intro: (date) => `Diese Dateien können bis zum ${date} heruntergeladen werden:`,
		action: "Dateien herunterladen",
		tag: "de-DE",
		start: "---------- Download-Links ----------",
		end: "---------- Ende der Download-Links ----------",
	},
	en: {
		intro: (date) => `These files can be downloaded until ${date}:`,
		action: "Download files",
		tag: "en-US",
		start: "---------- Download links ----------",
		end: "---------- End of download links ----------",
	},
};

export function toLinkLocale(value: unknown): LinkLocale {
	return value === "de" ? "de" : "en";
}

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}

/** Megabytes with one decimal, in the language's number format: "60.0 MB" or "60,0 MB". */
export function formatLinkFileSize(size: number, locale: LinkLocale): string {
	return `${new Intl.NumberFormat(COPY[locale].tag, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(size / 1_000_000)} MB`;
}

/** The expiry date written out ("19. Januar 2027", "January 19, 2027"), in UTC: the queue knows no reader's zone. */
export function formatLinkExpiry(expiresAt: Date, locale: LinkLocale): string {
	return new Intl.DateTimeFormat(COPY[locale].tag, { dateStyle: "long", timeZone: "UTC" }).format(expiresAt);
}

/** Control characters and line or paragraph separators, which would break a file's line in the text part. */
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;

/**
 * The block as HTML, in one element marked `data-mailflare-links`, and as text between its two marker lines. Each file
 * stays on one line: a control character or separator in its name is written as a space.
 */
export function buildLinkBlock(input: { url: string; files: LinkBlockFile[]; expiresAt: Date; locale: LinkLocale }): { html: string; text: string } {
	const copy = COPY[input.locale];
	const intro = copy.intro(formatLinkExpiry(input.expiresAt, input.locale));
	const lines = input.files.map((file) => `${file.filename.replace(LINE_BREAKING, " ")} (${formatLinkFileSize(file.size, input.locale)})`);
	const text = [copy.start, intro, ...lines.map((line) => `- ${line}`), `${copy.action}: ${input.url}`, copy.end].join("\n");
	const html = `<div data-mailflare-links=""><p>${escapeHtml(intro)}</p><ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>`
		+ `<p><a href="${escapeHtml(input.url)}">${escapeHtml(copy.action)}</a><br>${escapeHtml(input.url)}</p></div>`;
	return { html, text };
}

/** The opening tag of the folded quote or forwarded message the composers wrap (`data-mailflare-quote`). */
const HTML_QUOTE_START = /<div\b[^>]*\bdata-mailflare-quote\b[^>]*>/i;
/** A forwarded message's header line in the text part, as the web and iOS composers write it. */
const TEXT_FORWARD_HEADER = /^-{5,} (?:Forwarded message|Weitergeleitete Nachricht) -{5,}\s*$/;

function insertHtmlBlock(html: string, block: string): string {
	const quote = HTML_QUOTE_START.exec(html);
	return quote ? `${html.slice(0, quote.index)}${block}${html.slice(quote.index)}` : `${html}${block}`;
}

/** Above the first ">" line (with the "… wrote:" line above it) or forwarded message, otherwise at the end. */
function insertTextBlock(text: string, block: string): string {
	const lines = text.split("\n");
	let start = lines.findIndex((line) => line.startsWith(">") || TEXT_FORWARD_HEADER.test(line));
	if (start < 0) return [text.trim(), block].filter(Boolean).join("\n\n");
	if (lines[start].startsWith(">")) {
		let previous = start - 1;
		while (previous >= 0 && !lines[previous].trim()) previous -= 1;
		if (previous >= 0 && lines[previous].trim().endsWith(":")) start = previous;
	}
	return [lines.slice(0, start).join("\n").trim(), block, lines.slice(start).join("\n").trimEnd()].filter(Boolean).join("\n\n");
}

/**
 * The message body with the block in it: above the quoted history or forwarded message, so the recipient reads
 * it with the new text, otherwise at the end. A text-only message stays text-only.
 */
export function insertLinkBlock(body: { html?: string; text?: string }, block: { html: string; text: string }): { html?: string; text?: string } {
	return {
		html: body.html === undefined && body.text !== undefined ? undefined : insertHtmlBlock(body.html ?? "", block.html),
		text: insertTextBlock(body.text ?? "", block.text),
	};
}

/** An opening tag: its name and its attributes, where a quoted value may hold ">". */
const OPEN_TAG = /<([a-z][a-z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
/** One attribute: its name, then its value if it has one, so a value never counts as a name. */
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?/g;
const LINKS_ATTRIBUTE = "data-mailflare-links";

function hasLinksAttribute(attributes: string): boolean {
	for (const match of attributes.matchAll(ATTRIBUTE)) if (match[1].toLowerCase() === LINKS_ATTRIBUTE) return true;
	return false;
}

/** Where the element opened before `from` ends, after its matching closing tag; -1 when it is never closed. */
function elementEnd(html: string, name: string, from: number): number {
	const tags = new RegExp(`<(/?)${name}\\b[^>]*>`, "gi");
	tags.lastIndex = from;
	let depth = 1;
	for (let match = tags.exec(html); match; match = tags.exec(html)) {
		depth += match[1] ? -1 : 1;
		if (!depth) return tags.lastIndex;
	}
	return -1;
}

/** A line without the ">" of a program that quoted it, and without surrounding space. */
function unquoted(line: string): string {
	return line.replace(/^(?:>[ \t]?)*/, "").trim();
}

/**
 * A stored HTML body without its download block, for quoting it in a reply or forward: each element that carries
 * the attribute `data-mailflare-links` itself, with everything in it. A class, a value or text naming it does not count.
 */
export function stripLinkBlockHtml<T extends string | null | undefined>(html: T): T {
	if (typeof html !== "string" || !html.toLowerCase().includes(LINKS_ATTRIBUTE)) return html;
	let result = "", from = 0;
	const tags = new RegExp(OPEN_TAG.source, OPEN_TAG.flags);
	for (let match = tags.exec(html); match; match = tags.exec(html)) {
		if (!hasLinksAttribute(match[2])) continue;
		const end = elementEnd(html, match[1], tags.lastIndex);
		if (end < 0) continue;
		result += html.slice(from, match.index);
		from = tags.lastIndex = end;
	}
	return (result + html.slice(from)) as T;
}

/** A file's line; a separator another program left in a name (U+2028, a carriage return) does not end it. */
const FILE_LINE = /^- .+ \(\d[\d.,]* MB\)$/s;

/** The start line's language, when `line` is a start marker. */
function blockLanguage(line: string): (typeof COPY)[LinkLocale] | undefined {
	return Object.values(COPY).find(({ start }) => line === start);
}

/** Whether `line` is one of the block's own lines in that language: its intro, a file, or its link. */
function isBlockLine(line: string, copy: (typeof COPY)[LinkLocale]): "intro" | "file" | "link" | null {
	const [before, after] = copy.intro("\u0000").split("\u0000");
	if (line.length > before.length + after.length && line.startsWith(before) && line.endsWith(after)) return "intro";
	if (FILE_LINE.test(line)) return "file";
	if (line.startsWith(`${copy.action}: `) && /^\S+$/.test(line.slice(copy.action.length + 2))) return "link";
	return null;
}

/**
 * The index of the end marker of a block that starts at `start`: its start marker, then only its own lines (with its
 * link among them), then its end marker. -1 when it is not such a block, also when another start marker comes first.
 */
function blockEnd(lines: string[], start: number): number {
	const copy = blockLanguage(unquoted(lines[start]));
	if (!copy) return -1;
	let linked = false;
	for (let index = start + 1; index < lines.length; index += 1) {
		const line = unquoted(lines[index]);
		if (line === copy.end) return linked ? index : -1;
		const kind = blockLanguage(line) ? null : isBlockLine(line, copy);
		if (!kind) return -1;
		if (kind === "link") linked = true;
	}
	return -1;
}

/**
 * A stored text body without its download block (in either language), for quoting it in a reply or forward.
 * Only a whole block goes: start marker, its own lines, end marker, with the blank lines just above it; a block
 * another program quoted with ">" goes too. When another start marker comes before the end, the block is looked for
 * from that later one, and the lines before it stay.
 */
export function stripLinkBlockText<T extends string | null | undefined>(text: T): T {
	if (typeof text !== "string") return text;
	const lines = text.split("\n");
	const kept: string[] = [];
	for (let index = 0; index < lines.length; index += 1) {
		const end = blockEnd(lines, index);
		if (end < 0) { kept.push(lines[index]); continue; }
		while (kept.length && !unquoted(kept[kept.length - 1])) kept.pop();
		index = end;
		// Nothing above it: the blank lines that followed it go too.
		if (!kept.length) while (index + 1 < lines.length && !unquoted(lines[index + 1])) index += 1;
	}
	return kept.join("\n") as T;
}
