/** Services that answer any name under them with the address written into it (`127.0.0.1.nip.io`). */
const WILDCARD_DNS = ["nip.io", "sslip.io", "xip.io", "nip.direct", "traefik.me", "localtest.me", "lvh.me", "vcap.me", "lacolhost.com", "localhost.direct", "backname.io", "readme.io.localhost"];
/** Names that never mean a public host. */
const PRIVATE_SUFFIXES = ["localhost", "local", "localdomain", "internal", "intranet", "lan", "home", "home.arpa", "corp", "private", "test", "invalid"];

export const PUBLIC_HTTPS_URL_MESSAGE = "The address must use https:// and name a public host, not an IP address";

export function hostOf(hostname: string): string {
	return hostname.toLowerCase().replace(/\.+$/, "");
}

/** The URL parser has already turned `0x7f.1` or `2130706433` into dotted form; IPv6 arrives in brackets. */
export function isIpLiteral(hostname: string): boolean {
	return hostname.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostOf(hostname));
}

export function isForbiddenHostname(hostname: string): boolean {
	const host = hostOf(hostname);
	if (!host.includes(".")) return true;
	const under = (suffix: string) => host === suffix || host.endsWith(`.${suffix}`);
	return WILDCARD_DNS.some(under) || PRIVATE_SUFFIXES.some(under);
}

/**
 * Text-level check that a URL the server is asked to call names a public HTTPS host: no plain http, no
 * credentials, no IP literal, no wildcard-DNS service. It cannot see what the name resolves to; Workers'
 * egress refuses private addresses itself, and the self-hosted runtime also calls `assertResolvesPublic`
 * (`public-url.ts`).
 */
export function isPublicHttpsUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password && !!url.hostname && !isIpLiteral(url.hostname) && !isForbiddenHostname(url.hostname);
	} catch {
		return false;
	}
}

function isPublicIpv4(value: string): boolean {
	const parts = value.split(".").map(Number);
	if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
	const [a, b, c] = parts;
	if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
	if (a === 100 && b >= 64 && b <= 127) return false;
	if (a === 169 && b === 254) return false;
	if (a === 172 && b >= 16 && b <= 31) return false;
	if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) return false;
	if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
	if (a === 203 && b === 0 && c === 113) return false;
	return true;
}

/** Parses any textual IPv6 form (compressed, mixed dotted tail, zone id) into eight groups, or null. */
function parseIpv6(input: string): number[] | null {
	let value = input.split("%", 1)[0];
	const tail = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
	if (tail) {
		const octets = tail.slice(1).map(Number);
		if (octets.some((octet) => octet > 255)) return null;
		value = `${value.slice(0, tail.index)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
	}
	const halves = value.split("::");
	if (halves.length > 2) return null;
	const toGroups = (part: string) => (part === "" ? [] : part.split(":"));
	const head = toGroups(halves[0]);
	const rest = halves.length === 2 ? toGroups(halves[1]) : [];
	const missing = 8 - head.length - rest.length;
	if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
	const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest];
	if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
	return groups.map((group) => parseInt(group, 16));
}

const ipv4Of = (high: number, low: number) => `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;

/** Whether a resolved address is publicly routable, judged by its bytes rather than its spelling. */
export function isPublicAddress(address: string): boolean {
	const value = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
	if (!value.includes(":")) return isPublicIpv4(value);
	const g = parseIpv6(value);
	if (!g) return false;
	const leadingZeros = (count: number) => g.slice(0, count).every((group) => group === 0);
	// IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96, which covers :: and ::1) take the embedded address's verdict.
	if (leadingZeros(5) && g[5] === 0xffff) return isPublicIpv4(ipv4Of(g[6], g[7]));
	if (leadingZeros(6)) return isPublicIpv4(ipv4Of(g[6], g[7]));
	// NAT64 (64:ff9b::/96) and 6to4 (2002::/16) carry an IPv4 address; local-use NAT64 (64:ff9b:1::/48) is never public.
	if (g[0] === 0x64 && g[1] === 0xff9b) return g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && isPublicIpv4(ipv4Of(g[6], g[7]));
	if (g[0] === 0x2002) return isPublicIpv4(ipv4Of(g[1], g[2]));
	if (g[0] >> 8 === 0) return false;
	// Unique local (fc00::/7), link-local and old site-local (fe80::/10, fec0::/10), multicast (ff00::/8).
	const first = g[0] >> 8;
	return !(first === 0xfc || first === 0xfd || first === 0xfe || first === 0xff);
}

