import { DEFAULT_LINK_EXPIRY_DAYS, LINK_EXPIRY_DAYS } from "./large-file-policy";

export type LinkExpiryDays = (typeof LINK_EXPIRY_DAYS)[number];

/** 32 random bytes as base64url without padding: 43 characters. */
export function newLinkToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function normalizeExpiryDays(value: unknown): LinkExpiryDays {
	const days = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	return LINK_EXPIRY_DAYS.find((option) => option === days) ?? DEFAULT_LINK_EXPIRY_DAYS;
}

export function sharedLinkUrl(origin: string, token: string): string {
	return `${origin}/d/${token}`;
}
