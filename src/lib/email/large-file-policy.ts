/** Largest file that can go as a download link. */
export const LINK_FILE_MAX_BYTES = 5_000_000_000;
/** Largest total of linked files in one message. */
export const LINK_MESSAGE_MAX_BYTES = 10_000_000_000;
/** Most linked files (and pending uploads) in one message. */
export const LINK_FILE_MAX_COUNT = 20;
/** The composer uploads a file larger than this into the draft as soon as it is added. */
export const LINK_UPLOAD_THRESHOLD_BYTES = 8_000_000;
export const LINK_EXPIRY_DAYS = [7, 30, 90] as const;
export const DEFAULT_LINK_EXPIRY_DAYS = 30;
/** A multipart upload untouched this long belongs to an abandoned draft and is aborted. */
export const LINK_UPLOAD_ABANDON_MS = 24 * 60 * 60_000;
/** An upload untouched this long (no part, no resumed start) was left by a reload, closed tab or crash: it no longer holds a send. */
export const LINK_UPLOAD_STALE_MS = 10 * 60_000;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The public download host, or null when links are off (unset, unparsable, or plain HTTP off this machine). */
export function getFilesOrigin(env: Pick<CloudflareEnv, "FILES_ORIGIN">): string | null {
	const value = env.FILES_ORIGIN?.trim();
	if (!value) return null;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (url.protocol === "https:" || (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) return url.origin;
	return null;
}
