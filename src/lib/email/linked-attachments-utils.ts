import type { AttachmentContent } from "./attachment-types";
import { CLOUD_ATTACHMENT_THRESHOLD_BYTES } from "./attachment-policy";

/** Cloudflare's send binding takes messages up to 5 MiB; the margin covers MIME structure the estimate misses. */
export const CLOUDFLARE_MESSAGE_LIMIT_BYTES = 5 * 1024 * 1024 - 256 * 1024;

export function estimateMessageBytes(message: { subject: string; html?: string; text?: string; headers: Record<string, string> }): number {
	return new TextEncoder().encode(message.subject + (message.html ?? "") + (message.text ?? "") + JSON.stringify(message.headers)).byteLength + 8192;
}

function encodedBytes(size: number): number {
	return Math.ceil(size / 3) * 4 + 2048;
}

/**
 * Which in-memory files Cloudflare can carry: each at or under 3 MB, and in order while the estimated
 * message stays under its limit. The rest go as a link.
 */
export function planCloudflareAttachments(
	attachments: AttachmentContent[],
	message: { subject: string; html?: string; text?: string; headers: Record<string, string> },
): { direct: AttachmentContent[]; link: AttachmentContent[]; estimatedBytes: number } {
	let estimatedBytes = estimateMessageBytes(message);
	const direct: AttachmentContent[] = [];
	const link: AttachmentContent[] = [];
	for (const attachment of attachments) {
		const size = attachment.content.byteLength;
		if (size <= CLOUD_ATTACHMENT_THRESHOLD_BYTES && estimatedBytes + encodedBytes(size) <= CLOUDFLARE_MESSAGE_LIMIT_BYTES) {
			direct.push(attachment);
			estimatedBytes += encodedBytes(size);
		} else {
			link.push(attachment);
		}
	}
	return { direct, link, estimatedBytes };
}
