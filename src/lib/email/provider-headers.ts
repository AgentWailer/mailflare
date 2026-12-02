/** Headers whose word only counts from the receiving server, never from what the sender wrote into the message. */
const UNTRUSTED = new Set([
	"authentication-results", "arc-authentication-results", "arc-seal", "arc-message-signature", "received-spf", "received",
	"return-path", "x-ses-receipt", "x-ses-spam-verdict", "x-ses-virus-verdict", "x-ses-dkim-signature", "x-original-authentication-results",
]);
const MAX_HEADER_BLOCK_BYTES = 256 * 1024;
const MAX_HEADER_ENTRIES = 200;
const MAX_HEADER_VALUE = 2000;

/**
 * A bounded header map (lower-case names, first value wins) for providers that hand over only the message
 * (Resend), so auto-reply suppression and spam analysis see Auto-Submitted, Precedence, List-Id and the
 * like. Authentication results and trace headers are left out: in the message they are the sender's claim.
 */
export function readProviderHeaderMap(raw: ArrayBuffer): Record<string, string> {
	const head = new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(raw, 0, Math.min(raw.byteLength, MAX_HEADER_BLOCK_BYTES)));
	const end = head.search(/\r?\n\r?\n/);
	const lines = (end < 0 ? head : head.slice(0, end)).split(/\r?\n/);
	const map: Record<string, string> = {};
	let count = 0;
	let current: { name: string; value: string } | null = null;
	const flush = () => {
		if (!current || count >= MAX_HEADER_ENTRIES) return;
		const { name, value } = current;
		if (!UNTRUSTED.has(name) && !(name in map)) {
			map[name] = value.trim().slice(0, MAX_HEADER_VALUE);
			count += 1;
		}
	};
	for (const line of lines) {
		if (/^[ \t]/.test(line) && current) {
			if (current.value.length < MAX_HEADER_VALUE) current.value += " " + line.trim();
			continue;
		}
		flush();
		const colon = line.indexOf(":");
		current = colon > 0 && /^[!-9;-~]+$/.test(line.slice(0, colon)) ? { name: line.slice(0, colon).toLowerCase(), value: line.slice(colon + 1) } : null;
	}
	flush();
	return map;
}

/** A provider's own header map (SES lists the message's headers) loses the same sender-written claims. */
export function withoutUntrustedHeaders(headers: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(headers).filter(([name]) => !UNTRUSTED.has(name.toLowerCase())).slice(0, MAX_HEADER_ENTRIES));
}
