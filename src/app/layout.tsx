import type { Metadata, Viewport } from "next";
import { cookies } from "next/headers";
import { ForkSource } from "@/components/fork-source";
import { Providers } from "@/components/providers";
import { LanguageProvider } from "@/components/language-provider";
import { catalogScriptUrl } from "@/lib/i18n/catalog-registry";
import { DEFAULT_LOCALE, getDirection } from "@/lib/i18n/utils";
import { getRequestLocale, loadServerMessages } from "@/lib/i18n/server";
import { sidebarBootstrapScript } from "@/components/sidebar-state-utils";
import { earlyRequestsBootstrapScript } from "@/lib/auth/early-requests";
import { themeBootstrapScript } from "@/components/theme-utils";
import { TOUCH_ICON_DATA_URL } from "@/lib/branding/touch-icon";
import { FAVICON_DATA_URL } from "@/lib/branding/web-icons";
import "./globals.css";

export const metadata: Metadata = {
	title: "Mailflare",
	description: "Multi-tenant email on Cloudflare",
	appleWebApp: {
		capable: true,
		title: "Mailflare",
	},
	robots: {
		index: false,
		follow: false,
		noarchive: true,
		nosnippet: true,
		noimageindex: true,
		googleBot: {
			index: false,
			follow: false,
			noarchive: true,
			nosnippet: true,
			noimageindex: true,
		},
	},
};

export const viewport: Viewport = {
	width: "device-width",
	initialScale: 1,
	viewportFit: "cover",
	interactiveWidget: "resizes-content",
};

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
	const locale = await getRequestLocale();
	// A build with catalogue scripts sends the language as its own long-cached file: the server keeps
	// the catalogue for rendering and the page only names the script. Otherwise it travels in the page.
	const catalogScript = catalogScriptUrl(locale);
	const loaded = catalogScript || locale !== DEFAULT_LOCALE ? await loadServerMessages(locale) : undefined;
	const messages = catalogScript ? undefined : loaded;
	const dark = (await cookies()).get("mailflare-theme-color")?.value === "dark";
	return (
		<html lang={locale} dir={getDirection(locale)} className={dark ? "dark" : "light"} style={{ colorScheme: dark ? "dark" : "light", backgroundColor: dark ? "#202124" : "#f6f8fc" }} suppressHydrationWarning>
			<head>
				{/* WebKit must send the Access cookie when fetching installation metadata. */}
				<link rel="manifest" href="/manifest.webmanifest" crossOrigin="use-credentials" />
				{/* Vinext emits the modern mobile-web-app-capable name; retain Apple's explicit opt-in. */}
				<meta name="apple-mobile-web-app-capable" content="yes" />
				{/* Render chrome metadata before the bootstrap to avoid a second late-streamed status tag. */}
				<meta name="apple-mobile-web-app-status-bar-style" content={dark ? "black" : "default"} suppressHydrationWarning />
				<meta name="theme-color" content={dark ? "#202124" : "#f6f8fc"} suppressHydrationWarning />
				{catalogScript ? <script async src={catalogScript} /> : null}
				{/* Starts the session, mailbox and list requests while the application scripts are still loading. */}
				<script dangerouslySetInnerHTML={{ __html: earlyRequestsBootstrapScript }} />
				<script dangerouslySetInnerHTML={{ __html: sidebarBootstrapScript }} />
				<script dangerouslySetInnerHTML={{ __html: themeBootstrapScript }} />
				{/* In the page itself, because browsers and iOS fetch these without the Access cookie; here
				    rather than in the metadata, which a page's own icons would replace. */}
				<link rel="icon" type="image/png" sizes="32x32" href={FAVICON_DATA_URL} data-mailflare-favicon="" />
				<link rel="apple-touch-icon" sizes="180x180" href={TOUCH_ICON_DATA_URL} />
			</head>
			<body className="antialiased">
				<LanguageProvider initialLocale={locale} initialMessages={messages}><Providers>{children}</Providers><ForkSource /></LanguageProvider>
			</body>
		</html>
	);
}
