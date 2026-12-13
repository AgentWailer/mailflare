import { sql, type SQLWrapper } from "drizzle-orm";

/** Keep variable-length ID lists to one D1 binding, leaving room for scope and filters. */
export function inIdSet(column: SQLWrapper, ids: readonly string[]) {
	if (!ids.length) return sql`0`;
	if (ids.length === 1) return sql`${column} = ${ids[0]}`;
	return sql`${column} in (select value from json_each(${JSON.stringify(ids)}))`;
}
