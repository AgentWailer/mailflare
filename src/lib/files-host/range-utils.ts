const SINGLE_RANGE = /^bytes=(\d*)-(\d*)$/;

/**
 * One byte range of a file of `size` bytes, clamped to the file. Null means "send the whole file":
 * no header, a malformed one, another unit, or several ranges. "unsatisfiable" asks for a 416.
 */
export function parseRange(header: string | null, size: number): { start: number; end: number } | "unsatisfiable" | null {
	if (!header) return null;
	const match = SINGLE_RANGE.exec(header.trim());
	if (!match) return null;
	const [, first, last] = match;
	if (first === "" && last === "") return null;
	if (first === "") {
		const suffix = Number(last);
		if (suffix === 0 || size === 0) return "unsatisfiable";
		return { start: Math.max(size - suffix, 0), end: size - 1 };
	}
	const start = Number(first);
	const end = last === "" ? Infinity : Number(last);
	if (end < start) return null;
	if (start >= size) return "unsatisfiable";
	return { start, end: Math.min(end, size - 1) };
}
