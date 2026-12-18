import { authFetch } from "@/lib/auth/client";
import { appendOptimizedAvatar } from "@/lib/avatar-upload-client";
import { clearMailboxesCache, MAILBOXES_CHANGED_EVENT } from "@/components/mailbox-provider-utils";
import { throwIfReauthRequired, withReauthProof } from "@/lib/auth/reauth-client";
import type { ReauthProof } from "@/lib/auth/step-up-types";
import type {
	ManagedAccount,
	ManagedDomain,
	ManagedMailbox,
} from "./types";

export async function fetchManagedAccount(accountId: string): Promise<ManagedAccount> {
	const response = await authFetch(`/api/accounts/${accountId}`);
	const data = (await response.json()) as { account?: ManagedAccount; error?: string };
	if (!response.ok || !data.account) throw new Error(data.error ?? "Unable to load account");
	return data.account;
}

export async function saveManagedAccount(account: ManagedAccount, proof?: ReauthProof): Promise<void> {
	const response = await authFetch(`/api/accounts/${account.id}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(withReauthProof({
			name: account.name,
			role: account.role,
			disabled: account.disabled,
			canManageMailboxes: account.canManageMailboxes,
			canManageDomains: account.canManageDomains,
			canManageUsers: account.canManageUsers,
			forwardingEmail: account.forwardingEmail,
			password: account.newPassword || undefined,
		}, proof)),
	});
	const data = (await response.json()) as { error?: string };
	if (!response.ok) {
		throwIfReauthRequired(data);
		throw new Error(data.error ?? "Unable to update account");
	}
}

export async function deleteManagedAccount(accountId: string, confirmEmail: string): Promise<{ cleanupPending?: boolean }> {
	const response = await authFetch(`/api/accounts/${accountId}`, {
		method: "DELETE",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ confirmEmail }),
	});
	const data = await response.json() as { error?: string; cleanupPending?: boolean };
	if (!response.ok) throw new Error(data.error ?? "Unable to delete account");
	clearMailboxesCache();
	if (typeof window !== "undefined") window.dispatchEvent(new Event(MAILBOXES_CHANGED_EVENT));
	return data;
}

export type TransferCandidate = {
	id: string;
	email: string;
	name: string;
	hasAvatar: boolean;
	disabled: boolean;
};

export async function fetchTransferCandidates(): Promise<TransferCandidate[]> {
	const response = await authFetch("/api/accounts");
	const data = (await response.json()) as { accounts?: Array<{ id: string; email: string; name: string; hasAvatar?: boolean; disabled?: boolean }>; error?: string };
	if (!response.ok) throw new Error(data.error ?? "Unable to load accounts");
	return (data.accounts ?? []).map((account) => ({
		id: account.id,
		email: account.email,
		name: account.name,
		hasAvatar: !!account.hasAvatar,
		disabled: !!account.disabled,
	}));
}

export async function transferPrimaryAdmin(accountId: string): Promise<void> {
	const response = await authFetch(`/api/accounts/${accountId}/transfer-primary`, { method: "POST" });
	const data = (await response.json()) as { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Unable to transfer the primary admin role");
}

export async function uploadManagedAccountAvatar(accountId: string, file: File): Promise<void> {
	const form = new FormData();
	await appendOptimizedAvatar(form, file);
	const response = await authFetch(`/api/accounts/${accountId}/avatar`, { method: "POST", body: form });
	if (!response.ok) throw new Error("Unable to update avatar");
}

export function getManagedAccountAvatarUrl(accountId: string, version: number): string {
	return `/api/accounts/${accountId}/avatar${version ? `?v=${version}` : ""}`;
}

export async function fetchManagedMailboxes(accountId: string): Promise<ManagedMailbox[]> {
	const response = await authFetch(`/api/accounts/${accountId}/mailboxes`);
	const data = (await response.json()) as { mailboxes?: ManagedMailbox[]; error?: string };
	if (!response.ok) throw new Error(data.error ?? "Unable to load mailboxes");
	return data.mailboxes ?? [];
}

export async function fetchManagedDomains(): Promise<ManagedDomain[]> {
	const response = await authFetch("/api/domains");
	const data = (await response.json()) as { domains?: ManagedDomain[]; error?: string };
	if (!response.ok) throw new Error(data.error ?? "Unable to load domains");
	return data.domains ?? [];
}

export async function addManagedMailbox(
	account: ManagedAccount,
	input: { domainId: string; localPart: string },
): Promise<void> {
	const response = await authFetch("/api/mailboxes", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			ownerUserId: account.id,
			domainId: input.domainId,
			localPart: input.localPart,
			displayName: account.name,
			type: "personal",
		}),
	});
	const data = (await response.json()) as { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Unable to add mailbox");
}

export async function removeManagedMailbox(mailboxId: string): Promise<void> {
	const response = await authFetch(`/api/mailboxes/${mailboxId}`, { method: "DELETE" });
	const data = (await response.json()) as { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Unable to remove mailbox");
}
