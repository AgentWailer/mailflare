// The files host's HTML, rendered outside the app: no scripts, no external resources, every value escaped.
// The texts come from the catalogues (`filesPage.*`); the caller loads them and passes the translator.
import type { Translator } from "@/lib/i18n/utils";

export type PageLanguage = "de" | "en";

const LOCALES: Record<PageLanguage, string> = { de: "de-DE", en: "en-GB" };

export function escapeHtml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Decimal units, like the size limits: 9000000 is "9 MB". */
export function formatFileSize(bytes: number, language: PageLanguage): string {
	const units = ["B", "KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1000 && unit < units.length - 1) {
		value /= 1000;
		unit += 1;
	}
	const digits = unit === 0 || value >= 10 ? 0 : 1;
	return `${new Intl.NumberFormat(LOCALES[language], { maximumFractionDigits: digits }).format(value)} ${units[unit]}`;
}

/** The text of `key`, escaped, with already-escaped HTML put in for its placeholders. */
function html(t: Translator, key: Parameters<Translator>[0], values: Record<string, string> = {}): string {
	return escapeHtml(t(key)).replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match);
}

const STYLE = `body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:#f6f6f7;color:#18181b}
main{max-width:36rem;margin:3rem auto;padding:0 1rem}
.app{font-weight:600;color:#52525b;margin:0 0 1.5rem}
h1{font-size:1.375rem;line-height:1.3;margin:0 0 .5rem;overflow-wrap:break-word}
p{margin:0 0 1rem;color:#3f3f46;overflow-wrap:break-word}
ul{list-style:none;margin:1.5rem 0;padding:0;border:1px solid #e4e4e7;border-radius:.75rem;background:#fff}
li{display:flex;gap:1rem;align-items:center;padding:.875rem 1rem}
li+li{border-top:1px solid #e4e4e7}
.file{flex:1;min-width:0}
.name{display:block;font-weight:500;overflow-wrap:anywhere}
.size{display:block;font-size:.875rem;color:#71717a}
a.button{flex:none;padding:.5rem .875rem;border-radius:.5rem;background:#18181b;color:#fff;text-decoration:none;font-weight:500}
@media (prefers-color-scheme:dark){body{background:#09090b;color:#fafafa}.app,p{color:#a1a1aa}ul{background:#18181b;border-color:#27272a}li+li{border-color:#27272a}a.button{background:#fafafa;color:#18181b}}`;

function document(language: PageLanguage, titleHtml: string, appName: string, body: string): string {
	return `<!DOCTYPE html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${titleHtml} · ${escapeHtml(appName)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<p class="app">${escapeHtml(appName)}</p>
${body}
</main>
</body>
</html>
`;
}

export interface DownloadPageInput {
	language: PageLanguage;
	t: Translator;
	appName: string;
	token: string;
	senderAddress: string;
	expiresAt: Date;
	files: { attachmentId: string; filename: string; size: number }[];
}

export function renderDownloadPage({ language, t, appName, token, senderAddress, expiresAt, files }: DownloadPageInput): string {
	const sender = escapeHtml(senderAddress);
	const date = new Intl.DateTimeFormat(LOCALES[language], { dateStyle: "long", timeZone: "UTC" }).format(expiresAt);
	const items = files.map((file) => {
		const href = `/d/${encodeURIComponent(token)}/${encodeURIComponent(file.attachmentId)}`;
		return `<li><span class="file"><span class="name">${escapeHtml(file.filename)}</span><span class="size">${escapeHtml(formatFileSize(file.size, language))}</span></span><a class="button" href="${escapeHtml(href)}" download>${html(t, "filesPage.download")}</a></li>`;
	}).join("\n");
	const expiry = html(t, "filesPage.expires", { date: `<time datetime="${expiresAt.toISOString().slice(0, 10)}">${escapeHtml(date)}</time>` });
	return document(language, html(t, "filesPage.title"), appName, `<h1>${html(t, "filesPage.heading", { sender })}</h1>
<p>${html(t, "filesPage.intro", { sender })}</p>
<ul>
${items}
</ul>
<p>${expiry}</p>`);
}

/** The same bytes for every expired, revoked, unknown or emptied link in a language: nothing tells them apart. */
export function renderExpiredPage(language: PageLanguage, t: Translator, appName: string): string {
	return document(language, html(t, "filesPage.expiredTitle"), appName, `<h1>${html(t, "filesPage.expiredHeading")}</h1>
<p>${html(t, "filesPage.expiredBody")}</p>`);
}
