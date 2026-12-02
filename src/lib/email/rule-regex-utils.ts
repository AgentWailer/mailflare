/** Longest value a rule pattern is run against. Addresses and subjects are far shorter; bodies are cut. */
export const MAX_REGEX_INPUT = 10_000;

type Group = { atoms: { literalSeparator: boolean }[]; alternation: boolean; unbounded: boolean; wildcard: boolean; repeatedWildcards: number };

/** A bounded repetition this large backtracks like an unbounded one. */
const LARGE_REPEAT = 32;

/**
 * Rejects the pattern shapes that backtrack exponentially: a repeated group that holds an
 * alternation, a repeated wildcard, or another repetition with no punctuation fencing it off
 * (`(a+)+`, `(a|a)*`), and a polynomial chain of several repeated wildcards (`.*a.*b.*c`). Large
 * bounded repeats (`{1,1000}`) count as unbounded. `([^.]+\.)*` and a single `.*` stay allowed. A
 * heuristic, not a proof: matched input is also capped at MAX_REGEX_INPUT.
 */
export function isBacktrackingRisk(pattern: string): boolean {
	const newGroup = (): Group => ({ atoms: [], alternation: false, unbounded: false, wildcard: false, repeatedWildcards: 0 });
	const stack: Group[] = [newGroup()];
	const quantifier = /^(?:[*+?]|\{\d+(?:,\d*)?\})\??/;
	let index = 0;
	while (index < pattern.length) {
		const char = pattern[index];
		const group = stack[stack.length - 1];
		if (char === "(") {
			stack.push(newGroup());
			index += 1 + (/^\?(?:<[=!]|<[^>]*>|[:=!])/.exec(pattern.slice(index + 1))?.[0].length ?? 0);
			continue;
		}
		if (char === "|") {
			group.alternation = true;
			index += 1;
			continue;
		}
		let closed: Group | null = null;
		let separator = false;
		let wildcard = false;
		if (char === ")" && stack.length > 1) {
			closed = stack.pop()!;
			index += 1;
		} else if (char === "[") {
			index += 1;
			while (index < pattern.length && pattern[index] !== "]") index += pattern[index] === "\\" ? 2 : 1;
			index += 1;
		} else if (char === "\\") {
			separator = /[^A-Za-z0-9]/.test(pattern[index + 1] ?? "");
			index += 2;
		} else {
			separator = "@-_,;:/ ".includes(char);
			wildcard = char === ".";
			index += 1;
		}
		const repeat = quantifier.exec(pattern.slice(index))?.[0] ?? "";
		index += repeat.length;
		const upper = /^\{\d+,(\d+)\}/.exec(repeat)?.[1] ?? /^\{(\d+)\}/.exec(repeat)?.[1];
		const unbounded = /^[*+]|^\{\d+,\}/.test(repeat) || (upper !== undefined && Number(upper) > LARGE_REPEAT);
		const parent = stack[stack.length - 1];
		if (closed) {
			const fenced = !!(closed.atoms[0]?.literalSeparator || closed.atoms.at(-1)?.literalSeparator);
			if (unbounded && (closed.alternation || closed.wildcard || (closed.unbounded && !fenced))) return true;
			parent.unbounded ||= closed.unbounded;
			parent.wildcard ||= closed.wildcard;
		}
		parent.unbounded ||= unbounded;
		parent.wildcard ||= wildcard && unbounded;
		// Each further repeated wildcard in one sequence multiplies the ways a failing match can split the input.
		if (wildcard && unbounded && ++parent.repeatedWildcards > 2) return true;
		parent.atoms.push({ literalSeparator: separator && !repeat });
	}
	return false;
}
