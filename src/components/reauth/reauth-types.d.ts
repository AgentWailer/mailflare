import type { ReauthErrorCode, ReauthProof } from "@/lib/auth/step-up-types";

export type ReauthPrompt = {
	totpRequired: boolean;
	/** Why the previous attempt was refused; null on the first ask. */
	failure: Exclude<ReauthErrorCode, "reauth_required"> | null;
	/** Counts the asks in one confirmation, so the dialog can tell a new refusal from the last one. */
	attempt: number;
	busy: boolean;
	resolve: (proof: ReauthProof | null) => void;
};

export type ReauthDialogProps = {
	prompt: ReauthPrompt;
	onSubmit: (proof: ReauthProof) => void;
	onCancel: () => void;
};
