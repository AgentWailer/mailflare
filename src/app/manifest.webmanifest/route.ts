import type { MetadataRoute } from "next";
import { MAILTO_HANDLER_PATH } from "@/components/compose/mailto-utils";
import { MANIFEST_ICON_192_DATA_URL, MANIFEST_ICON_512_DATA_URL } from "@/lib/branding/web-icons";

// Use an explicit route, rather than file-based manifest metadata, so the root
// layout can emit exactly one credentialed manifest link for Cloudflare Access.
export function GET(): Response {
	const manifest: MetadataRoute.Manifest = {
		name: "Mailflare",
		short_name: "Mailflare",
		description: "Email, anywhere.",
		// Preserve the identity previously inferred from start_url.
		id: "/inbox",
		start_url: "/inbox",
		scope: "/",
		display: "standalone",
		background_color: "#ffffff",
		theme_color: "#ffffff",
		icons: [
			// Pictures inside the manifest: browsers fetch an installed app's icons without the Access cookie.
			{ src: MANIFEST_ICON_192_DATA_URL, sizes: "192x192", type: "image/png" },
			{ src: MANIFEST_ICON_512_DATA_URL, sizes: "512x512", type: "image/png" },
		],
		// The installed app offers itself for mail links clicked anywhere on the computer.
		protocol_handlers: [{ protocol: "mailto", url: MAILTO_HANDLER_PATH }],
	};
	return Response.json(manifest, {
		headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-cache" },
	});
}
