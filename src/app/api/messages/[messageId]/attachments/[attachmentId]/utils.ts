import { truncateUtf8 } from "@/lib/email/inbound-limits";
import { attachmentPreviewKind } from "@/lib/email/attachment-preview";

 
const CONTROL_AND_BIDI = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function getAttachmentContentDisposition(filename: string, inline: boolean): string {
	// Rows stored before filenames were capped can still be long; keep the header bounded.
	const cleaned = truncateUtf8(filename.replace(CONTROL_AND_BIDI, "").trim(), 180) || "attachment";
	// Header values must be ByteStrings (a name with characters above U+00FF made Headers.set throw):
	// an ASCII fallback for old clients, and the real name as RFC 5987 filename*.
	const fallback = cleaned.replace(/[^\x20-\x7e]/g, "_").replace(/["\\%]/g, "_");
	const encoded = encodeURIComponent(cleaned).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
	return `${inline ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export function isPreviewableAttachmentType(contentType: string, filename?: string): boolean {
	return attachmentPreviewKind(contentType, filename) !== "unsupported";
}
