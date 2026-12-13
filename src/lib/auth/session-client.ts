"use client";

import { AUTH_SESSION_CHANGED_EVENT, authFetch, ensureClientSessionScope, getClientSessionToken } from "./client";
import type { CurrentUser } from "@/hooks/use-current-user";

export type SessionSnapshot = {
	status: number;
	data: {
		user?: CurrentUser & { timeZone?: string | null };
		hasMailboxes?: boolean;
		isSetup?: boolean;
		managesDns?: boolean;
	} | null;
};
let generation = 0;
let cached: { token: string | null; at: number; value: SessionSnapshot } | null = null;
let pending: { token: string | null; generation: number; promise: Promise<SessionSnapshot> } | null = null;
let startedOnce = false;

export function clearSessionSnapshot() {
	generation++;
	cached = null;
	pending = null;
}
if (typeof window !== "undefined") window.addEventListener(AUTH_SESSION_CHANGED_EVENT, clearSessionSnapshot);

/** Share startup identity metadata. API authorization still checks every live request.
 * Guards request fresh validation; their children reuse the just-validated response.
 */
export function fetchSessionSnapshot(force = false): Promise<SessionSnapshot> {
	const token = getClientSessionToken();
	if (pending?.token === token && pending.generation === generation) return pending.promise;
	if (!force && cached?.token === token && Date.now() - cached.at < 5_000) return Promise.resolve(cached.value);
	const requestGeneration = generation;
	const promise = (async () => {
		// The first validation of a page load may be the one the page started before the scripts ran.
		const response = await authFetch("/api/auth/me", { cache: "no-store", redirectOnUnauthorized: false, signal: AbortSignal.timeout(5_000), early: !startedOnce, priority: "high" });
		startedOnce = true;
		const value = { status: response.status, data: response.ok ? await response.json() as SessionSnapshot["data"] : null };
		if (requestGeneration === generation && token === getClientSessionToken()) {
			const scope = response.ok && value.data?.user ? ensureClientSessionScope() : token;
			cached = response.ok ? { token: scope, at: Date.now(), value } : null;
		}
		return value;
	})().finally(() => { if (pending?.promise === promise) pending = null; });
	pending = { token, generation: requestGeneration, promise };
	return promise;
}
