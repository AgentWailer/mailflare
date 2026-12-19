import { getAttachmentContentDisposition } from "@/app/api/messages/[messageId]/attachments/[attachmentId]/utils";
import { clientRateLimitKey } from "@/lib/auth/rate-limit-utils";
import { DEFAULT_APP_NAME, getBranding } from "@/lib/branding/service";
import { getFilesOrigin } from "@/lib/email/large-file-policy";
import { recordDownload, resolveSharedLink } from "@/lib/email/shared-links";
import type { ResolvedSharedLink } from "@/lib/email/shared-links-types";
import { pickPageLanguage, renderDownloadPage, renderExpiredPage } from "./page";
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

/** True only on the public download host; false whenever FILES_ORIGIN is unset, so the mail host is untouched. */
export function isFilesHost(request: Request, env: Pick<CloudflareEnv, "FILES_ORIGIN">): boolean {
	const origin = getFilesOrigin(env);
	if (!origin) return false;
	return new URL(request.url).host === new URL(origin).host;
}

/** Answers GET /d/<token> and GET /d/<token>/<attachmentId>; everything else is a plain 404. */
export async function handleFilesHostRequest(request: Request, env: CloudflareEnv): Promise<Response> {
	const segments = new URL(request.url).pathname.split("/");
	// "/d/<token>" splits to ["", "d", token]; "/d/<token>/<id>" to ["", "d", token, id].
	const routed = request.method === "GET" && segments[0] === "" && segments[1] === "d"
		&& (segments.length === 3 || segments.length === 4) && segments.slice(2).every((segment) => segment !== "");
	if (!routed) return notFound();
	if (!(await allowRequest(env, request))) return plain("Too many requests", 429);
	const [, , token, attachmentId] = segments;
	const resolved = TOKEN.test(token) ? await resolveSharedLink(env, token) : null;
	const live = resolved && resolved.files.length > 0 ? resolved : null;
	if (attachmentId === undefined) return downloadPage(request, env, token, live);
	if (!live || !ATTACHMENT_ID.test(attachmentId)) return notFound();
	return serveFile(request, env, live, attachmentId);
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

async function downloadPage(request: Request, env: CloudflareEnv, token: string, live: ResolvedSharedLink | null): Promise<Response> {
	const language = pickPageLanguage(request.headers.get("accept-language"));
	const appName = await getBranding(env).then((branding) => branding.appName, () => DEFAULT_APP_NAME);
	const html = live
		? renderDownloadPage({ language, appName, token, senderAddress: live.senderAddress, expiresAt: live.link.expiresAt, files: live.files })
		: renderExpiredPage(language, appName);
	return new Response(html, {
		status: live ? 200 : 404,
		headers: { ...COMMON_HEADERS, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_CSP, "Content-Language": language, Vary: "Accept-Language" },
	});
}

async function serveFile(request: Request, env: CloudflareEnv, live: ResolvedSharedLink, attachmentId: string): Promise<Response> {
	const file = live.files.find((candidate) => candidate.attachmentId === attachmentId);
	if (!file) return notFound();
	const rangeHeader = request.headers.get("range");
	// Without a Range header one read gives the size; a range needs the size before the read.
	const whole = rangeHeader ? null : await env.BUCKET.get(file.r2Key);
	const head = whole ?? (rangeHeader ? await env.BUCKET.head(file.r2Key) : null);
	if (!head) return notFound();
	const size = head.size;
	const headers: Record<string, string> = {
		...COMMON_HEADERS,
		"Content-Type": "application/octet-stream",
		"Content-Disposition": getAttachmentContentDisposition(file.filename, false),
		"Content-Security-Policy": FILE_CSP,
		"X-Content-Type-Options": "nosniff",
		"Accept-Ranges": "bytes",
		ETag: head.httpEtag,
	};
	// If-Range naming another version of the file asks for the whole file instead of the range.
	const ifRange = request.headers.get("if-range");
	const range = ifRange && ifRange !== head.httpEtag ? null : parseRange(rangeHeader, size);
	if (range === "unsatisfiable") {
		return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
	}
	const object = range
		? await env.BUCKET.get(file.r2Key, { range: { offset: range.start, length: range.end - range.start + 1 } })
		: whole ?? await env.BUCKET.get(file.r2Key);
	if (!object) return notFound();
	if (!range || range.start === 0) await recordDownload(env, live.link.id, file.attachmentId);
	if (!range) return new Response(object.body, { status: 200, headers: { ...headers, "Content-Length": String(size) } });
	return new Response(object.body, {
		status: 206,
		headers: { ...headers, "Content-Length": String(range.end - range.start + 1), "Content-Range": `bytes ${range.start}-${range.end}/${size}` },
	});
}

function plain(body: string, status: number): Response {
	return new Response(body, { status, headers: { ...COMMON_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Content-Security-Policy": "default-src 'none'" } });
}

function notFound(): Response {
	return plain("Not found", 404);
}
