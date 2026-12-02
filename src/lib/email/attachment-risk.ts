import type { AttachmentRisk, AttachmentRiskLevel, AttachmentRiskReason } from "./attachment-risk-types";

/**
 * Attachment risk without an antivirus engine: file types that run code or carry macros, names that disguise
 * their type, and the contents of ZIP archives (bounded). It does not find malware in an ordinary-looking file;
 * it stops a one-click download of what is dangerous by design.
 */

/** Run code when opened. */
const EXECUTABLE = new Set([
	"exe", "scr", "com", "pif", "bat", "cmd", "msi", "msp", "mst", "msix", "msixbundle", "appx", "appxbundle", "application",
	"dll", "cpl", "ocx", "sys", "drv", "xll", "msc", "jar", "jnlp", "js", "jse", "vb", "vbs", "vbe", "wsf", "wsh", "ws", "wsc",
	"ps1", "ps1xml", "ps2", "psc1", "psd1", "psm1", "lnk", "hta", "reg", "apk", "appimage", "scf", "url", "website", "chm",
	"gadget", "inf", "sh", "command", "app", "pkg", "dmg", "diagcab", "settingcontent-ms", "library-ms", "searchconnector-ms",
	"iqy", "slk", "xbap",
]);
/** Office formats that carry macros. */
const MACRO = new Set(["docm", "dotm", "xlsm", "xltm", "xlsb", "xlam", "pptm", "potm", "ppam", "ppsm", "sldm"]);
/** Open in a browser or mount like a disk: common phishing and smuggling containers. */
const CONTAINER = new Set(["html", "htm", "xhtml", "xht", "shtml", "mht", "mhtml", "svg", "svgz", "iso", "img", "vhd", "vhdx", "one"]);
const ARCHIVE = new Set(["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "cab", "ace", "arj", "lzh", "z"]);
const ARCHIVE_TYPES = /^application\/(zip|x-zip|x-zip-compressed|x-rar|x-rar-compressed|vnd\.rar|x-7z-compressed|gzip|x-gzip|x-tar|x-bzip2|x-xz|vnd\.ms-cab-compressed)$/;
const PROGRAM_TYPES = new Set(["application/x-msdownload", "application/x-msdos-program", "application/x-ms-installer", "application/x-msi", "application/x-sh", "application/x-executable", "application/vnd.microsoft.portable-executable", "application/hta", "application/x-ms-shortcut"]);
const DOCUMENT_LOOKING = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "txt", "rtf", "jpg", "jpeg", "png", "gif", "heic", "csv", "mp3", "mp4", "mov", "zip"]);
const HIDDEN = /[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/;

const MAX_ZIP_ENTRIES = 1000;
export const MAX_ZIP_DIRECTORY_BYTES = 1024 * 1024;
const MAX_REASONS = 5;
const rank: Record<AttachmentRiskLevel, number> = { ok: 0, warning: 1, blocked: 2 };

/** Windows drops trailing dots and spaces, so `setup.exe.` and `setup.exe ` are saved as `setup.exe`. */
function extensions(filename: string): string[] {
	const name = filename.toLowerCase().split(/[\\/]/).pop() ?? "";
	return name.replace(/[.\s]+$/, "").split(".").slice(1).map((part) => part.trim());
}

export function mergeRisks(...risks: AttachmentRisk[]): AttachmentRisk {
	let level: AttachmentRiskLevel = "ok";
	const reasons: AttachmentRiskReason[] = [];
	const seen = new Set<string>();
	for (const risk of risks) {
		if (rank[risk.level] > rank[level]) level = risk.level;
		for (const reason of risk.reasons) {
			const key = `${reason.code}\u0000${reason.extension ?? ""}\u0000${reason.inside ?? ""}`;
			if (!seen.has(key)) { seen.add(key); reasons.push(reason); }
		}
	}
	return { level, reasons: reasons.slice(0, MAX_REASONS) };
}

/** Risk judged from the name and declared type alone; anything that could be a ZIP is at least a warning. */
export function assessAttachmentRisk(attachment: { filename: string; type?: string | null }): AttachmentRisk {
	let level: AttachmentRiskLevel = "ok";
	const reasons: AttachmentRiskReason[] = [];
	const raise = (next: AttachmentRiskLevel, reason: AttachmentRiskReason) => {
		if (rank[next] > rank[level]) level = next;
		reasons.push(reason);
	};
	const exts = extensions(attachment.filename);
	const last = exts.at(-1) ?? "";
	const type = (attachment.type ?? "").toLowerCase().split(";")[0].trim();
	if (HIDDEN.test(attachment.filename)) raise("blocked", { code: "hidden-characters" });
	if (EXECUTABLE.has(last)) raise("blocked", { code: "runs-code", extension: last });
	else if (MACRO.has(last)) raise("blocked", { code: "macros", extension: last });
	else if (CONTAINER.has(last)) raise("warning", { code: "container", extension: last });
	else if (ARCHIVE.has(last) || ARCHIVE_TYPES.test(type)) raise("warning", { code: "archive" });
	const previous = exts.at(-2);
	if (previous && DOCUMENT_LOOKING.has(previous) && previous !== last && (EXECUTABLE.has(last) || MACRO.has(last) || CONTAINER.has(last))) {
		raise("blocked", { code: "double-extension", extension: previous });
	}
	if (PROGRAM_TYPES.has(type)) raise("blocked", { code: "declared-program" });
	return { level, reasons };
}

/** Whether the bytes may be a ZIP whose central directory is worth reading. */
export function mayBeZip(attachment: { filename: string; type?: string | null }): boolean {
	return extensions(attachment.filename).at(-1) === "zip" || /^application\/(zip|x-zip|x-zip-compressed)$/.test((attachment.type ?? "").toLowerCase().split(";")[0].trim());
}

/** The end-of-central-directory record in the last bytes of a ZIP, if there is one. */
export function locateZipDirectory(tail: Uint8Array): { entries: number; offset: number; size: number } | null {
	const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
	for (let index = tail.byteLength - 22; index >= 0; index -= 1) {
		if (view.getUint32(index, true) === 0x06054b50) {
			return { entries: view.getUint16(index + 10, true), size: view.getUint32(index + 12, true), offset: view.getUint32(index + 16, true) };
		}
	}
	return null;
}

/** The names inside a ZIP, read from its central directory without extracting anything. */
export function inspectZipDirectory(end: { entries: number; offset: number; size: number }, directory: Uint8Array | null): AttachmentRisk {
	if (end.size === 0xffffffff || end.offset === 0xffffffff || end.entries === 0xffff) return { level: "warning", reasons: [{ code: "archive-unchecked" }] };
	if (end.entries > MAX_ZIP_ENTRIES || end.size > MAX_ZIP_DIRECTORY_BYTES) return { level: "warning", reasons: [{ code: "archive-too-large" }] };
	if (!directory) return { level: "warning", reasons: [{ code: "archive-unchecked" }] };
	const view = new DataView(directory.buffer, directory.byteOffset, directory.byteLength);
	const decoder = new TextDecoder();
	const risks: AttachmentRisk[] = [];
	let encrypted = false;
	let position = 0;
	for (let seen = 0; seen < end.entries && position + 46 <= directory.byteLength; seen += 1) {
		if (view.getUint32(position, true) !== 0x02014b50) break;
		const flags = view.getUint16(position + 8, true);
		const nameLength = view.getUint16(position + 28, true);
		const extraLength = view.getUint16(position + 30, true);
		const commentLength = view.getUint16(position + 32, true);
		if (position + 46 + nameLength > directory.byteLength) break;
		if (flags & 1) encrypted = true;
		const name = decoder.decode(directory.subarray(position + 46, position + 46 + nameLength));
		const inner = assessAttachmentRisk({ filename: name });
		// An archive inside an archive is not opened further, and is not itself a reason.
		if (rank[inner.level] >= rank.blocked || inner.reasons.some((reason) => reason.code === "container")) {
			risks.push({ level: inner.level, reasons: inner.reasons.map((reason) => ({ ...reason, inside: name.slice(0, 200) })) });
		}
		position += 46 + nameLength + extraLength + commentLength;
	}
	if (encrypted) risks.push({ level: "warning", reasons: [{ code: "archive-encrypted" }] });
	return mergeRisks(...risks);
}
