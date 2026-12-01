"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { BrandingContextValue } from "./branding-provider-types";
import { DEFAULT_BRANDING, fetchBranding } from "./branding-provider-utils";

const BrandingContext = createContext<BrandingContextValue | null>(null);

export function BrandingProvider({ children }: { children: React.ReactNode }) {
	const [branding, setBranding] = useState(DEFAULT_BRANDING);
	const [iconVersion, setIconVersion] = useState(0);
	const previousName = useRef(DEFAULT_BRANDING.appName);

	const refreshBranding = useCallback(async () => {
		const nextBranding = await fetchBranding();
		setBranding(nextBranding);
		setIconVersion(Date.now());
		if (document.title === "Mailflare" || document.title === previousName.current) {
			document.title = nextBranding.appName;
		}
		previousName.current = nextBranding.appName;
	}, []);

	// A custom icon replaces the packaged tab icon. It is fetched by the page, which carries the
	// Access cookie, because the browser's own icon request would not.
	useEffect(() => {
		if (!branding.hasCustomIcon) return;
		const link = document.querySelector<HTMLLinkElement>("link[data-mailflare-favicon]");
		const packaged = link?.getAttribute("href") ?? null;
		let address: string | null = null;
		let cancelled = false;
		void fetch(`/api/branding/icon?v=${iconVersion}`, { cache: "no-store" }).then(async response => {
			if (!response.ok || cancelled) return;
			address = URL.createObjectURL(await response.blob());
			if (cancelled) { URL.revokeObjectURL(address); address = null; return; }
			link?.setAttribute("href", address);
		}).catch(() => undefined);
		return () => {
			cancelled = true;
			if (!address) return;
			if (packaged) link?.setAttribute("href", packaged);
			URL.revokeObjectURL(address);
		};
	}, [branding.hasCustomIcon, iconVersion]);

	useEffect(() => {
		// eslint-disable-next-line react-hooks/set-state-in-effect -- Load remote branding once after mount; preserve the SSR defaults until then.
		void refreshBranding();
	}, [refreshBranding]);

	return (
		<BrandingContext.Provider value={{
			...branding,
			iconUrl: branding.hasCustomIcon ? `/api/branding/icon?v=${iconVersion}` : "/icon-96.png?v=2",
			refreshBranding,
		}}>
			{children}
		</BrandingContext.Provider>
	);
}

export function useBranding() {
	return useContext(BrandingContext) ?? {
		...DEFAULT_BRANDING,
		iconUrl: "/icon-96.png?v=2",
		refreshBranding: async () => undefined,
	};
}
