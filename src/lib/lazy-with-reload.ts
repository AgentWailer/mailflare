import { createElement, lazy, type ComponentProps, type ComponentType, type LazyExoticComponent, type ReactNode } from "react";
import { LoadFailedNotice } from "@/components/load-failed-notice";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the constraint of React.lazy, which keeps each component's own props
type AnyComponent = ComponentType<any>;
const notice = () => createElement(LoadFailedNotice);

/**
 * `React.lazy` for a component in its own chunk. A tab opened before a deploy still names the previous
 * build's chunks, which the new deploy no longer serves, so the import fails. Instead of the framework's
 * error screen, `fallback` renders with the component's props: by default a notice in its place that
 * offers to reload the page. The page is never reloaded without being asked.
 */
export function lazyWithReload<T extends AnyComponent>(load: () => Promise<T>, fallback: (props: ComponentProps<T>) => ReactNode = notice): LazyExoticComponent<T> {
	return lazy(() => load().then(component => ({ default: component }), () => ({ default: fallback as T })));
}
