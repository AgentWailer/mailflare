import { invalidArguments } from "./errors";

/** Both query methods use signed positions and anchor offsets. A zero limit is valid. */
export function queryPage(args: Record<string, unknown>, maxLimit: number) {
	const number = (name: string, fallback: number) => {
		const value = args[name] ?? fallback;
		if (typeof value !== "number" || !Number.isSafeInteger(value)) throw invalidArguments(`Invalid ${name}`);
		return value;
	};
	const limit = number("limit", maxLimit);
	if (limit < 0) throw invalidArguments("Invalid limit");
	const anchor = args.anchor;
	if (anchor != null && typeof anchor !== "string") throw invalidArguments("Invalid anchor");
	if (args.calculateTotal != null && typeof args.calculateTotal !== "boolean") throw invalidArguments("Invalid calculateTotal");
	return {
		anchor,
		anchorOffset: anchor == null ? 0 : number("anchorOffset", 0),
		position: anchor == null ? number("position", 0) : 0,
		limit: Math.min(maxLimit, limit),
	};
}
