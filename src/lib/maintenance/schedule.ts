import { recoverPaperlessJobs } from "@/lib/paperless/jobs";
import { recoverBulkJobs } from "@/lib/messages/bulk-jobs";
import { runScheduledDatabaseBackup, recoverDatabaseBackups } from "@/lib/backups/runner";
import { runAgentMaintenance } from "@/lib/agent/maintenance";
import { runTrashRetention } from "@/lib/email/trash-retention";
import { recoverMboxJobs } from "@/lib/import/mbox-jobs";
import { recoverMboxSortingJobs } from "@/lib/import/mbox-sorting";
import { recoverContentAudits } from "@/lib/mail-sorting/audit-jobs";
import { runDriveTrashRetention } from "@/lib/drive/retention";
import { runSharedLinkRetention } from "@/lib/email/shared-link-retention";
import { pruneMailChanges } from "@/lib/app-sync/prune";
import { refreshPlannerStatistics } from "@/lib/maintenance/planner-statistics";
import { isRawSweepSlot, sweepOrphanedRawMail } from "@/lib/email/raw-sweeper";
import { recoverGmailSentSync } from "@/lib/import/gmail-sent-sync";
import { recoverOutboundJobs } from "@/lib/email/send";
import { safeErrorCategory } from "@/lib/security/logging";

const recurringTasks = {
	recoverOutboundJobs,
	runAgentMaintenance,
	recoverMboxJobs,
	recoverGmailSentSync,
	recoverDatabaseBackups,
	recoverBulkJobs,
	recoverMboxSortingJobs,
	recoverContentAudits,
	recoverPaperlessJobs,
	runTrashRetention,
};
const tasks = {
	...recurringTasks,
	runScheduledDatabaseBackup,
	runDriveTrashRetention,
	runSharedLinkRetention,
	pruneMailChanges,
	refreshPlannerStatistics,
	sweepOrphanedRawMail,
};
export type MaintenanceTask = keyof typeof tasks;

const recurring = Object.keys(recurringTasks) as MaintenanceTask[];

// Separate the larger scans and deletes from each other and the 02:00 UTC backup.
// Node catches up missed slots within the hour, one per tick.
const daily: [number, MaintenanceTask][] = [
	[0, "runScheduledDatabaseBackup"],
	[10, "runDriveTrashRetention"],
	[20, "pruneMailChanges"],
	[30, "refreshPlannerStatistics"],
	[40, "runSharedLinkRetention"],
];

export function workerTasks(cron: string, now: Date): MaintenanceTask[] {
	// Both triggers fire at 02:00. Only the five-minute trigger owns recurring work.
	if (cron === "0 2 * * *") return ["runScheduledDatabaseBackup"];
	if (cron !== "*/5 * * * *") return [];
	const due = [...recurring];
	if (now.getUTCHours() === 2) {
		for (const [minute, task] of daily) {
			if (minute !== 0 && minute === now.getUTCMinutes()) due.push(task);
		}
	}
	if (isRawSweepSlot(now)) due.push("sweepOrphanedRawMail");
	return due;
}

export function nodeTasks(now: Date, lastRun: Map<MaintenanceTask, string>): MaintenanceTask[] {
	const day = now.toISOString().slice(0, 10);
	const due = [...recurring];
	let task: MaintenanceTask | undefined;
	if (isRawSweepSlot(now)) task = "sweepOrphanedRawMail";
	if (now.getUTCHours() === 2) {
		task = daily.find(([minute, name]) => minute <= now.getUTCMinutes() && lastRun.get(name) !== day)?.[1];
	}
	if (task && lastRun.get(task) !== day) {
		lastRun.set(task, day);
		due.push(task);
	}
	return due;
}

export async function runMaintenanceTask(task: MaintenanceTask, env: CloudflareEnv, now: Date) {
	const start = Date.now();
	try {
		await tasks[task](env, now);
	} catch (error) {
		console.error("Maintenance failed", { task, durationMs: Date.now() - start, error: safeErrorCategory(error) });
		// Avoid propagating database errors containing private data into the runtime logs.
		if (task !== "sweepOrphanedRawMail") throw new Error(`Maintenance failed: ${task}`);
		return;
	}
	const durationMs = Date.now() - start;
	if (durationMs >= 1000) console.info("Slow maintenance", { task, durationMs });
}
