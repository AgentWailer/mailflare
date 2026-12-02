import { cookies } from "next/headers";
import { hasValidSessionMutationOrigin, isCrossSiteRequest } from "./origin";
import { SESSION_COOKIE, getUserFromSession } from "@/lib/auth/session";
import { getExplicitSessionToken } from "./session-header";


/** Shared authentication boundary for session routes, including the cookie CSRF check. */
export async function resolveCurrentUser(env: CloudflareEnv, request?: Request) {
	const bearerToken = getExplicitSessionToken(request);
	const cookieToken = bearerToken ? undefined : (await cookies()).get(SESSION_COOKIE)?.value;
	// The one origin check for every cookie-authenticated change: a page on another site (or a
	// sibling subdomain) cannot make the browser send this site's cookie with a POST, PUT, PATCH
	// or DELETE. Tokens the client supplies itself (the app's header, a bearer token) are exempt,
	// since browsers never attach them on their own. A change that says it comes from elsewhere is
	// refused as such even without a cookie; one with the cookie must show it comes from here.
	if (!bearerToken && request && !["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase())
		&& (isCrossSiteRequest(request) || (cookieToken && !hasValidSessionMutationOrigin(request)))) {
		return { user: null, failure: "origin" } as const;
	}
	const token = bearerToken ?? cookieToken;
	if (!token) return { user: null, failure: "unauthorized" } as const;
	const user = await getUserFromSession(env, token);
	if (!user || user.disabled) return { user: null, failure: "unauthorized" } as const;
	return { user, failure: null } as const;
}

export async function getCurrentUser(env: CloudflareEnv, request?: Request) {
	return (await resolveCurrentUser(env, request)).user;
}

export async function requireUser(env: CloudflareEnv, request?: Request) {
	const user = await getCurrentUser(env, request);
	if (!user) throw new Error("Unauthorized");
	return user;
}
