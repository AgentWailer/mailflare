import { clientRateLimitKey } from "@/lib/auth/rate-limit-utils";

export async function allowLoginAttempt(env: CloudflareEnv, request: Request): Promise<boolean> {
	if (!env.LOGIN_RATE_LIMIT) return true;
	const key = clientRateLimitKey(request.headers.get("cf-connecting-ip"));
	try {
		const outcome = await env.LOGIN_RATE_LIMIT.limit({ key });
		return outcome.success;
	} catch (error) {
		console.warn("Login rate limiter unavailable", error);
		return true;
	}
}
