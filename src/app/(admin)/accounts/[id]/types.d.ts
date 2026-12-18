export type ManagedAccount = {
	id: string;
	email: string;
	name: string;
	role: "admin" | "user";
	isPrimaryAdmin: boolean;
	disabled: boolean;
	canManageMailboxes: boolean;
	canManageDomains: boolean;
	canManageUsers: boolean;
	forwardingEmail: string | null;
	canForwardEmail: boolean;
	hasAvatar: boolean;
	/** Whether the signed-in admin may modify this account. */
	editable: boolean;
	/** Whether the signed-in admin may change this account's role. */
	canChangeRole: boolean;
	/** Whether the signed-in admin may hand the primary role to this account. */
	canTransferPrimary: boolean;
	/** Server-authorized deletion, excluding the actor and the primary admin. */
	deletable: boolean;
	/** Only ever set client-side when an admin types a new password; never returned by the API. */
	newPassword?: string;
};

export type ManagedMailbox = {
	id: string;
	localPart: string;
	displayName: string | null;
	domainId: string;
	hostname: string;
};

export type ManagedDomain = { id: string; hostname: string };
