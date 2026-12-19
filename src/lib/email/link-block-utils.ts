/**
 * The block appended to an outgoing message whose files go as a download link. It is built on the server,
 * also in the queue where no catalogue is loaded, and goes into the mail itself, so its two languages live
 * here rather than in the interface catalogues.
 */
export type LinkLocale = "de" | "en";

export type LinkBlockFile = { filename: string; size: number };

const COPY: Record<LinkLocale, { intro: (date: string) => string; action: string; tag: string }> = {
	de: {
		intro: (date) => `Diese Dateien können bis zum ${date} heruntergeladen werden:`,
		action: "Dateien herunterladen",
		tag: "de-DE",
	},
	en: {
		intro: (date) => `These files can be downloaded until ${date}:`,
		action: "Download files",
		tag: "en-US",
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

export function buildLinkBlock(input: { url: string; files: LinkBlockFile[]; expiresAt: Date; locale: LinkLocale }): { html: string; text: string } {
	const copy = COPY[input.locale];
	const intro = copy.intro(formatLinkExpiry(input.expiresAt, input.locale));
	const lines = input.files.map((file) => `${file.filename} (${formatLinkFileSize(file.size, input.locale)})`);
	const text = [intro, ...lines.map((line) => `- ${line}`), `${copy.action}: ${input.url}`].join("\n");
	const html = `<div data-mailflare-links=""><p>${escapeHtml(intro)}</p><ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>`
		+ `<p><a href="${escapeHtml(input.url)}">${escapeHtml(copy.action)}</a><br>${escapeHtml(input.url)}</p></div>`;
	return { html, text };
}

/** The message body with the block after it. */
export function appendLinkBlock(body: { html?: string; text?: string }, block: { html: string; text: string }): { html?: string; text?: string } {
	return {
		html: body.html === undefined && body.text !== undefined ? undefined : `${body.html ?? ""}${block.html}`,
		text: [body.text?.trim(), block.text].filter(Boolean).join("\n\n"),
	};
}
