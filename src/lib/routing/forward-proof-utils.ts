import type { ForwardRuleShape } from "./forward-proof-types";

const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();

/**
 * True when saving `next` makes a forward rule send mail somewhere new or send more mail there:
 * a new forward, a different target, a disabled forward switched on, a different copy mailbox,
 * or different match criteria (turning "to: sales" into "*" copies far more to the same address).
 * Re-saving an unchanged rule, switching it off or changing only its name or order needs nothing.
 */
export function forwardRuleWidens(existing: ForwardRuleShape | null, next: ForwardRuleShape): boolean {
	if (next.action !== "forward" || !next.forwardTo?.trim() || next.enabled === false) return false;
	if (!existing || existing.action !== "forward" || !existing.forwardTo) return true;
	if (!same(existing.forwardTo, next.forwardTo)) return true;
	if (existing.enabled === false) return true;
	if ((existing.mailboxId ?? "") !== (next.mailboxId ?? "")) return true;
	return !same(existing.matchField, next.matchField)
		|| !same(existing.matchOperator, next.matchOperator)
		|| (existing.matchValue ?? "").trim() !== (next.matchValue ?? "").trim()
		|| (existing.conditions ?? "[]") !== (next.conditions ?? "[]")
		|| (existing.conditionMode ?? "all") !== (next.conditionMode ?? "all");
}
