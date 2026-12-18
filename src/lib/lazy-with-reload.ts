import { lazy, type ComponentType, type LazyExoticComponent } from "react";

const RELOADED_AT_KEY = "mailflare-stale-chunk-reload";
const RELOAD_GUARD_MS = 60_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the constraint of React.lazy, which keeps each component's own props
type AnyComponent = ComponentType<any>;
const renderNothing = () => null;

/**
 * `React.lazy` for a component in its own chunk. A tab opened before a deploy still names the previous
 * build's chunks, which the new deploy no longer serves, so the import fails. The page then reloads once
 * to pick up the current build, the loading state staying in place meanwhile. If the import fails again
 * within a minute of that reload, or the device is offline, `fallback` renders (nothing by default)
 * instead of the framework's error screen.
 */
export function lazyWithReload<T extends AnyComponent>(load: () => Promise<T>, fallback?: T): LazyExoticComponent<T> {
	return lazy(() => load().then(component => ({ default: component }), () => {
		if (reloadOnce()) return new Promise<never>(() => {});
		return { default: (fallback ?? renderNothing) as T };
	}));
}

function reloadOnce(): boolean {
	if (typeof window === "undefined" || !navigator.onLine) return false;
	try {
		const last = Number(sessionStorage.getItem(RELOADED_AT_KEY));
		if (last && Date.now() - last < RELOAD_GUARD_MS) return false;
		sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now()));
	} catch {
		return false;
	}
	window.location.reload();
	return true;
}
