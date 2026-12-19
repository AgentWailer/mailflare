import { getAttachmentContentDisposition } from "@/app/api/messages/[messageId]/attachments/[attachmentId]/utils";
import { clientRateLimitKey } from "@/lib/auth/rate-limit-utils";
import { DEFAULT_APP_NAME, getBranding } from "@/lib/branding/service";
import { getFilesOrigin } from "@/lib/email/large-file-policy";
import { recordDownload, resolveSharedLink } from "@/lib/email/shared-links";
import type { ResolvedSharedLink } from "@/lib/email/shared-links-types";
import { loadServerMessages } from "@/lib/i18n/server";
import { createTranslator, negotiateLocale } from "@/lib/i18n/utils";
import { renderDownloadPage, renderExpiredPage, type PageLanguage } from "./page";
import { parseRange } from "./range-utils";

const COMMON_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Robots-Tag": "noindex",
	"Referrer-Policy": "no-referrer",
};
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; frame-ancestors 'none'";
const FILE_CSP = "default-src 'none'; sandbox";
const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
const ATTACHMENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * True only on the public download host; false whenever FILES_ORIGIN is unset, so the mail host is untouched.
 * The host name alone decides, without port or trailing dot: the platform delivers `files.<domain>:8443` and
 * `files.<domain>.` to the Worker too, and those must not reach the app.
 */
export function isFilesHost(request: Request, env: Pick<CloudflareEnv, "FILES_ORIGIN">): boolean {
	const origin = getFilesOrigin(env);
	if (!origin) return false;
	return hostName(request.url) === hostName(origin);
}

/** URL already lowercases the host name; a fully qualified name's trailing dot names the same host. */
function hostName(url: string): string {
	return new URL(url).hostname.toLowerCase().replace(/\.$/, "");
}

/**
 * Answers GET /d/<token> and GET or HEAD /d/<token>/<attachmentId>; everything else is a plain 404.
 * A database or storage failure is a plain 500, never the platform's error page.
 */
export async function handleFilesHostRequest(request: Request, env: CloudflareEnv, ctx: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
	try {
		return await route(request, env, ctx);
	} catch (error) {
		console.error("Files host request failed", error);
		return plain("Something went wrong", 500);
	}
}

async function route(request: Request, env: CloudflareEnv, ctx: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
	const segments = new URL(request.url).pathname.split("/");
	// "/d/<token>" splits to ["", "d", token]; "/d/<token>/<id>" to ["", "d", token, id].
	const shaped = segments[0] === "" && segments[1] === "d" && segments.slice(2).every((segment) => segment !== "");
	const isPage = shaped && segments.length === 3 && request.method === "GET";
	const isFile = shaped && segments.length === 4 && (request.method === "GET" || request.method === "HEAD");
	if (!isPage && !isFile) return notFound();
	const [, , token, attachmentId] = segments;
	// Page views are charged up front; file requests only when their token does not resolve, so the
	// many range requests of one download under a valid link are never turned away.
	if (isPage && !(await allowRequest(env, request))) return tooMany();
	const resolved = TOKEN.test(token) ? await resolveSharedLink(env, token) : null;
	const live = resolved && resolved.files.length > 0 ? resolved : null;
	if (isPage) return downloadPage(request, env, token, live);
	if (!live) return (await allowRequest(env, request)) ? notFound() : tooMany();
	if (!ATTACHMENT_ID.test(attachmentId)) return notFound();
	return serveFile(request, env, ctx, live, attachmentId);
}

async function allowRequest(env: CloudflareEnv, request: Request): Promise<boolean> {
	if (!env.FILES_RATE_LIMIT) return true;
	const key = `files:${clientRateLimitKey(request.headers.get("cf-connecting-ip"))}`;
	try {
		return (await env.FILES_RATE_LIMIT.limit({ key })).success;
	} catch (error) {
		console.warn("Files rate limiter unavailable", error);
		return true;
	}
}

/** German when the browser asks for it before another language, otherwise English; English if the catalogue cannot be read. */
async function pageTexts(request: Request) {
	const wanted: PageLanguage = negotiateLocale(request.headers.get("accept-language")) === "de" ? "de" : "en";
	const messages = await loadServerMessages(wanted);
	const language: PageLanguage = messages ? wanted : "en";
	return { language, t: createTranslator(language, messages) };
}

async function downloadPage(request: Request, env: CloudflareEnv, token: string, live: ResolvedSharedLink | null): Promise<Response> {
	const { language, t } = await pageTexts(request);
	const appName = await getBranding(env).then((branding) => branding.appName, () => DEFAULT_APP_NAME);
	const html = live
		? renderDownloadPage({ language, t, appName, token, senderAddress: live.senderAddress, expiresAt: live.link.expiresAt, files: live.files })
		: renderExpiredPage(language, t, appName);
	return new Response(html, {
		status: live ? 200 : 404,
		headers: { ...COMMON_HEADERS, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_CSP, "Content-Language": language, Vary: "Accept-Language" },
	});
}

async function serveFile(request: Request, env: CloudflareEnv, ctx: Pick<ExecutionContext, "waitUntil">, live: ResolvedSharedLink, attachmentId: string): Promise<Response> {
	const file = live.files.find((candidate) => candidate.attachmentId === attachmentId);
	if (!file) return notFound();
	const headOnly = request.method === "HEAD";
	const rangeHeader = request.headers.get("range");
	// A plain GET reads once and takes the size from that read; HEAD and ranges need the size first.
	const whole = headOnly || rangeHeader ? null : await env.BUCKET.get(file.r2Key);
	const meta = whole ?? (headOnly || rangeHeader ? await env.BUCKET.head(file.r2Key) : null);
	if (!meta) return notFound();
	const size = meta.size;
	const headers: Record<string, string> = {
		...COMMON_HEADERS,
		"Content-Type": "application/octet-stream",
		"Content-Disposition": getAttachmentContentDisposition(file.filename, false),
		"Content-Security-Policy": FILE_CSP,
		"X-Content-Type-Options": "nosniff",
		"Accept-Ranges": "bytes",
		ETag: meta.httpEtag,
	};
	// If-Range naming another version of the file asks for the whole file instead of the range.
	const ifRange = request.headers.get("if-range");
	const range = ifRange && ifRange !== meta.httpEtag ? null : parseRange(rangeHeader, size);
	if (range === "unsatisfiable") {
		return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
	}
	const status = range ? 206 : 200;
	Object.assign(headers, range
		? { "Content-Length": String(range.end - range.start + 1), "Content-Range": `bytes ${range.start}-${range.end}/${size}` }
		: { "Content-Length": String(size) });
	if (headOnly) return new Response(null, { status, headers });
	const object = range
		? await env.BUCKET.get(file.r2Key, { range: { offset: range.start, length: range.end - range.start + 1 } })
		: whole ?? await env.BUCKET.get(file.r2Key);
	if (!object) return notFound();
	if (!range || range.start === 0) {
		ctx.waitUntil(recordDownload(env, live.link.id, file.attachmentId).catch((error) => console.error("Could not count a download", error)));
	}
	return new Response(object.body, { status, headers });
}

function plain(body: string, status: number): Response {
	return new Response(body, { status, headers: { ...COMMON_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Content-Security-Policy": "default-src 'none'" } });
}

function notFound(): Response {
	return plain("Not found", 404);
}

function tooMany(): Response {
	return plain("Too many requests", 429);
}
