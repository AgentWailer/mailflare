import { queryDns } from "@/lib/dns-query";
import { hostOf, isPublicAddress, PUBLIC_HTTPS_URL_MESSAGE } from "./public-url-utils";

export { isForbiddenHostname, isIpLiteral, isPublicAddress, isPublicHttpsUrl, PUBLIC_HTTPS_URL_MESSAGE } from "./public-url-utils";

const looksLikeAddress = (value: string) => value.includes(":") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value);

/**
 * A public name can still point at a private address. Resolve it over DNS-over-HTTPS and require every
 * address to be public. Only the self-hosted runtime needs this; redirects stay off at the call site.
 */
export async function assertResolvesPublic(hostname: string): Promise<void> {
	const [v4, v6] = await Promise.all([queryDns(hostOf(hostname), "A"), queryDns(hostOf(hostname), "AAAA")]);
	// Answers include the CNAME chain; only the addresses at its end are judged.
	const addresses = [...v4, ...v6].filter(looksLikeAddress);
	if (!addresses.length || addresses.some((address) => !isPublicAddress(address))) throw new Error(PUBLIC_HTTPS_URL_MESSAGE);
}
