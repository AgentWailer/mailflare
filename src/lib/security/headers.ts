const csp = [
	"default-src 'self'",
	// PDF decoders use WebAssembly; permit that without permitting JavaScript eval.
	"script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://challenges.cloudflare.com",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob: https:",
	"font-src 'self' data:",
	"connect-src 'self' ws: wss: https://challenges.cloudflare.com",
	// 'self' lets the Drive preview show PDFs and text files in an iframe.
	"frame-src 'self' https://challenges.cloudflare.com",
	"object-src 'none'",
	"base-uri 'self'",
	"form-action 'self'",
	"frame-ancestors 'self'",
].join("; ");

export function getSecurityHeaders() {
	// Network previews use plain HTTP too; forcing their assets to HTTPS breaks loading.
	const development = process.env.NODE_ENV === "development";
	return [
		{ key: "X-Robots-Tag", value: "noindex, nofollow, noarchive, nosnippet, noimageindex" },
		{ key: "Content-Security-Policy", value: development ? csp : `${csp}; upgrade-insecure-requests` },
		...(development ? [] : [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }]),
		{ key: "X-Content-Type-Options", value: "nosniff" },
		{ key: "X-Frame-Options", value: "SAMEORIGIN" },
		// No window the app opens, or that opens the app, keeps a reference to it. The app opens other
		// windows only with noopener, and nothing reads window.opener.
		{ key: "Cross-Origin-Opener-Policy", value: "same-origin" },
		{ key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
		{
			key: "Permissions-Policy",
			value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
		},
	];
}
