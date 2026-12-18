import type { NextConfig } from "next";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getSecurityHeaders } from "./src/lib/security/headers";

const { version } = JSON.parse(readFileSync(join(import.meta.dirname, "package.json"), "utf8")) as { version: string };

const nextConfig: NextConfig = {
	// Inlined by both builds (Next and vinext), so the browser gets the version without bundling package.json.
	env: { MAILFLARE_VERSION: version },
	distDir: process.env.MAILFLARE_RUNTIME === "node" ? ".next-node" : undefined,
	turbopack: {
		root: import.meta.dirname,
		resolveAlias: process.env.MAILFLARE_RUNTIME === "node" ? {
			"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
		} : {},
	},
  allowedDevOrigins: ['mail.dev'],
	typescript: {
    // !! WARN !!
    // Dangerously allow production builds to successfully complete
    // even if your project has type errors.
    ignoreBuildErrors: true,
	  },
	// Native and server-only packages used by the self-hosted runtime; never bundle them.
	serverExternalPackages: ["better-sqlite3", "nodemailer", "smtp-server", "ws"],
	experimental: {
		// Multipart uploads to /api/send and draft attachments can reach 25 MB plus form overhead.
		serverActions: { bodySizeLimit: "30mb" },
	},
	async headers() {
		return [
			{
				source: "/(.*)",
				headers: getSecurityHeaders(),
			},
		];
	},
};

export default nextConfig;
