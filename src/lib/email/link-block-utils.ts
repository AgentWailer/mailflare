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

/** The block as HTML, in one element marked `data-mailflare-links`, and as text between its two marker lines. */
export function buildLinkBlock(input: { url: string; files: LinkBlockFile[]; expiresAt: Date; locale: LinkLocale }): { html: string; text: string } {
	const copy = COPY[input.locale];
	const intro = copy.intro(formatLinkExpiry(input.expiresAt, input.locale));
	const lines = input.files.map((file) => `${file.filename} (${formatLinkFileSize(file.size, input.locale)})`);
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

const HTML_BLOCK = /<div\b[^>]*\bdata-mailflare-links\b[^>]*>[\s\S]*?<\/div>/gi;

/** A line without the ">" of a program that quoted it, and without surrounding space. */
function unquoted(line: string): string {
	return line.replace(/^(?:>[ \t]?)*/, "").trim();
}

/** A stored HTML body without its download block, for quoting it in a reply or forward. */
export function stripLinkBlockHtml<T extends string | null | undefined>(html: T): T {
	return (typeof html === "string" ? html.replace(HTML_BLOCK, "") : html) as T;
}

/**
 * A stored text body without its download block (in either language), for quoting it in a reply or forward.
 * The block goes from its first marker line to its last, with the blank lines just above it; a block another
 * program quoted with ">" goes too. A first marker without a last one is left alone.
 */
export function stripLinkBlockText<T extends string | null | undefined>(text: T): T {
	if (typeof text !== "string") return text;
	const lines = text.split("\n");
	const kept: string[] = [];
	for (let index = 0; index < lines.length; index += 1) {
		const copy = Object.values(COPY).find(({ start }) => unquoted(lines[index]) === start);
		const end = copy ? lines.findIndex((line, later) => later > index && unquoted(line) === copy.end) : -1;
		if (end < 0) { kept.push(lines[index]); continue; }
		while (kept.length && !unquoted(kept[kept.length - 1])) kept.pop();
		index = end;
		// Nothing above it: the blank lines that followed it go too.
		if (!kept.length) while (index + 1 < lines.length && !unquoted(lines[index + 1])) index += 1;
	}
	return kept.join("\n") as T;
}
