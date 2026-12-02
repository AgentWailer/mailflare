/** The columns of a routing rule that decide where it forwards and which mail it forwards. */
export type ForwardRuleShape = {
	action: string | null;
	forwardTo: string | null | undefined;
	enabled: boolean | null | undefined;
	mailboxId?: string | null;
	matchField?: string | null;
	matchOperator?: string | null;
	matchValue?: string | null;
	/** Mailbox rules: the extra conditions as stored (JSON text). */
	conditions?: string | null;
	conditionMode?: string | null;
};
