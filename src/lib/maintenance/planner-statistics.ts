import { safeErrorCategory } from "@/lib/security/logging";

/**
 * `0x10000` checks every table, not only those this connection has queried; `0x02` runs ANALYZE where the
 * statistics are missing or a table has grown well past them. SQLite caps the work per index itself.
 */
const OPTIMIZE = "PRAGMA optimize=0x10002";

/**
 * Daily job: keeps the query planner's statistics (`sqlite_stat1`) present and current on D1 and the
 * self-hosted SQLite.
 *
 * A database that was never analysed has none, and the planner then takes every index starting with
 * `mailbox_id` as equally selective. In a one-mailbox installation that is the whole archive: the inbound
 * check whether a Message-ID already names a thread, conversation label and thread counts, and the app's
 * sync page walked tens of thousands of index rows instead of their own index. Hot statements whose plan
 * must not depend on statistics keep their `indexed by` hints; `tests/planner-statistics.test.mjs` compares
 * the plans of the real routes before and after this job.
 */
export async function refreshPlannerStatistics(env: Pick<CloudflareEnv, "DB">): Promise<boolean> {
	try {
		await env.DB.prepare(OPTIMIZE).run();
		return true;
	} catch (error) {
		// An optimisation, never needed for correctness: a database that refuses the pragma is not a failed job.
		console.warn("Query planner statistics were not refreshed", safeErrorCategory(error));
		return false;
	}
}
