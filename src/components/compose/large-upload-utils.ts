import type { TranslationKey } from "@/lib/i18n/types";
import type { ComposeAttachmentPolicy } from "./attachment-policy-types";
import type { LargeUploadState } from "./types";

export const LINK_EXPIRY_OPTIONS = [7, 30, 90] as const;
export const DEFAULT_LINK_EXPIRY = 30;
/** How often a part that failed is sent again before the upload counts as failed. */
export const PART_RETRIES = 3;

const DEFAULT_UPLOAD_THRESHOLD_BYTES = 8_000_000;
const DEFAULT_LINK_FILE_MAX_BYTES = 5_000_000_000;
/** The composer may attach at most this many files; linked files do not count. */
const MAX_ATTACHED_FILES = 10;

type SizedFile = { name: string; size: number };
type StoredFile = { size: number; linked?: true };
export type PlanError = { key: TranslationKey; vars?: Record<string, number> };
export type NewFilesPlan<T extends SizedFile> = { ok: true; classic: T[]; large: T[] } | { ok: false; error: PlanError };

/** Identifies a picked file across attempts, so picking it again continues its upload. */
export function uploadFingerprint(file: { name: string; size: number; lastModified: number }): string {
	return `${file.name}:${file.size}:${file.lastModified}`;
}

export function planParts(size: number, partSize: number): { count: number; lastPartSize: number } {
	if (size <= 0) return { count: 0, lastPartSize: 0 };
	const count = Math.ceil(size / partSize);
	return { count, lastPartSize: size - (count - 1) * partSize };
}

/** Byte range of part `partNumber` (from 1), end exclusive. */
export function partRange(partNumber: number, partSize: number, size: number): { start: number; end: number } {
	const start = (partNumber - 1) * partSize;
	return { start, end: Math.min(size, start + partSize) };
}

/** The parts still to send, in order, leaving out those the server already holds. */
export function nextParts(total: number, uploaded: readonly number[]): number[] {
	const held = new Set(uploaded);
	return Array.from({ length: total }, (_, index) => index + 1).filter((part) => !held.has(part));
}

export function uploadedBytes(uploaded: readonly number[], partSize: number, size: number): number {
	return uploaded.reduce((total, part) => {
		const { start, end } = partRange(part, partSize, size);
		return total + Math.max(0, end - start);
	}, 0);
}

export function isLargeUpload(size: number, policy: ComposeAttachmentPolicy): boolean {
	return !!policy.linksEnabled && size > (policy.uploadThresholdBytes ?? DEFAULT_UPLOAD_THRESHOLD_BYTES);
}

/** Wait before sending a failed part again: 1 s, 2 s, 4 s. */
export function retryDelay(attempt: number): number {
	return 1000 * 2 ** (attempt - 1);
}

/**
 * Which of the files just added go with the request (classic) and which are uploaded into the draft, or why
 * they are refused. With links on, only files that go as attachments take the attachment count and total:
 * classic files and stored files at or under the cap that are not linked. Uploads are checked per file;
 * the server enforces the per-message link limits. Without links every file counts, as before, and a file
 * over the cap is refused with the reason.
 */
export function planNewFiles<T extends SizedFile>(
	files: readonly T[],
	current: { attachments: readonly SizedFile[]; stored: readonly StoredFile[] },
	policy: ComposeAttachmentPolicy,
): NewFilesPlan<T> {
	const capBytes = policy.maxMb * 1_000_000;
	const large = files.filter((file) => isLargeUpload(file.size, policy));
	const classic = files.filter((file) => !isLargeUpload(file.size, policy));
	const stored = policy.linksEnabled ? current.stored.filter((item) => !item.linked && item.size <= capBytes) : current.stored;
	const attached = [...current.attachments, ...classic];
	if (stored.length + attached.length > MAX_ATTACHED_FILES) return { ok: false, error: { key: "compose.error.maxAttachments" } };
	if (!policy.linksEnabled && classic.some((file) => file.size > capBytes)) return { ok: false, error: { key: "compose.error.linksUnavailable" } };
	const linkMax = policy.linkFileMaxBytes ?? DEFAULT_LINK_FILE_MAX_BYTES;
	if (large.some((file) => file.size > linkMax)) return { ok: false, error: { key: "compose.error.linkFileSize", vars: { max: Math.round(linkMax / 1_000_000_000) } } };
	const total = [...stored, ...attached].reduce((sum, item) => sum + item.size, 0);
	if (total > capBytes) return { ok: false, error: { key: "compose.error.totalSize", vars: { max: policy.maxMb } } };
	return { ok: true, classic, large };
}

/**
 * Whether the message will carry a download link for sure: an upload, a stored file over the attachment cap,
 * or a forward's linked file. Whether Cloudflare links a smaller file depends on the From domain's provider,
 * which the composer does not know, so those are not counted.
 */
export function sendsAsLink(
	current: { uploads: readonly { state: LargeUploadState }[]; stored: readonly StoredFile[] },
	policy: ComposeAttachmentPolicy,
): boolean {
	if (!policy.linksEnabled) return false;
	const capBytes = policy.maxMb * 1_000_000;
	return current.uploads.some((upload) => upload.state === "uploading" || upload.state === "done") || current.stored.some((item) => item.linked || item.size > capBytes);
}
