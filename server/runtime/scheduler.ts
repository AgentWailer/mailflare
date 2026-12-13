import { nodeTasks, runMaintenanceTask, type MaintenanceTask } from "@/lib/maintenance/schedule";

export function startScheduler(env: CloudflareEnv) {
	const lastRun = new Map<MaintenanceTask, string>();
	const running = new Set<MaintenanceTask>();
	function start(task: MaintenanceTask, now: Date) {
		if (running.has(task)) return;
		running.add(task);
		void runMaintenanceTask(task, env, now)
			.catch(() => { /* Logged with a safe category by runMaintenanceTask. */ })
			.finally(() => running.delete(task));
	}

	// The in-process queue loses timers on restart. Requeue stale, due jobs as soon
	// as consumers are ready. The regular tick also catches jobs still in their grace period.
	start("recoverOutboundJobs", new Date());
	const timer = setInterval(() => {
		const now = new Date();
		for (const task of nodeTasks(now, lastRun)) start(task, now);
	}, 60_000);
	return () => clearInterval(timer);
}
