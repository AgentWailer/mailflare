/**
 * The key a client's requests are counted under. An IPv4 address counts on its
 * own; an IPv6 address counts with its whole /64, because one connection is
 * usually handed a /64 and could otherwise take a fresh address per attempt.
 * IPv4-mapped IPv6 counts as the IPv4 address. Anything unreadable is counted
 * as it was given, so it cannot dodge the limit by being malformed.
 */
export function clientRateLimitKey(address: string | null | undefined): string {
	const raw = (address ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
	if (!raw) return "unknown";
	if (!raw.includes(":")) return raw;
	const withoutZone = raw.replace(/%.*$/, "");
	const hextets = expandIpv6(withoutZone);
	if (!hextets) return raw;
	const mapped = hextets.slice(0, 5).every((part) => part === 0) && hextets[5] === 0xffff;
	if (mapped) return [hextets[6] >> 8, hextets[6] & 255, hextets[7] >> 8, hextets[7] & 255].join(".");
	return `${hextets.slice(0, 4).map((part) => part.toString(16)).join(":")}::/64`;
}

/** Eight 16-bit groups, or null when the text is not an IPv6 address. */
function expandIpv6(text: string): number[] | null {
	let address = text;
	const lastColon = address.lastIndexOf(":");
	const embedded = address.slice(lastColon + 1);
	if (embedded.includes(".")) {
		// A trailing dotted IPv4 part stands for the last two groups.
		const octets = embedded.split(".");
		if (octets.length !== 4 || !octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)) return null;
		const [a, b, c, d] = octets.map(Number);
		address = `${address.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
	}
	const halves = address.split("::");
	if (halves.length > 2) return null;
	const parse = (part: string) => (part ? part.split(":") : []);
	const head = parse(halves[0]);
	const rest = halves.length === 2 ? parse(halves[1]) : [];
	if (![...head, ...rest].every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null;
	const known = head.length + rest.length;
	if (halves.length === 1 ? known !== 8 : known > 7) return null;
	const zeros = 8 - known;
	return [...head, ...Array<string>(zeros).fill("0"), ...rest].map((group) => parseInt(group, 16));
}
