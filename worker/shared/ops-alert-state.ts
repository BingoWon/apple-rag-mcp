const DEFAULT_REPEAT_MS = 30 * 60 * 1000;

export interface OutageTransition {
	readonly shouldAlert: boolean;
	readonly kind: "opened" | "reminder" | "suppressed";
	readonly failureCount: number;
	readonly durationMs: number;
}

export interface RecoveryTransition {
	readonly recovered: boolean;
	readonly failureCount: number;
	readonly durationMs: number;
}

interface AlertStateRow {
	first_failed_at: number;
	last_alert_at: number;
	failure_count: number;
}

/**
 * Cross-isolate outage deduplication and recovery tracking backed by D1.
 * Healthy runs execute at most one primary-key lookup and zero D1 writes.
 */
export async function recordOpsOutage(
	db: D1Database | undefined,
	key: string,
	errorMessage: string,
	options: { now?: number; repeatMs?: number } = {},
): Promise<OutageTransition> {
	const now = options.now ?? Date.now();
	const repeatMs = options.repeatMs ?? DEFAULT_REPEAT_MS;
	const summary = errorMessage.slice(0, 500);

	if (!db) {
		return { shouldAlert: true, kind: "opened", failureCount: 1, durationMs: 0 };
	}

	try {
		const existing = await db
			.prepare(
				"SELECT first_failed_at, last_alert_at, failure_count FROM ops_alert_state WHERE key = ?",
			)
			.bind(key)
			.first<AlertStateRow>();

		if (!existing) {
			await db
				.prepare(
					`INSERT INTO ops_alert_state (key, status, first_failed_at, last_alert_at, failure_count, last_error)
					 VALUES (?, 'outage', ?, ?, 1, ?)
					 ON CONFLICT(key) DO UPDATE SET
					   status = 'outage',
					   failure_count = ops_alert_state.failure_count + 1,
					   last_error = excluded.last_error`,
				)
				.bind(key, now, now, summary)
				.run();
			return { shouldAlert: true, kind: "opened", failureCount: 1, durationMs: 0 };
		}

		const failureCount = existing.failure_count + 1;
		const durationMs = Math.max(0, now - existing.first_failed_at);
		const shouldRemind = now - existing.last_alert_at >= repeatMs;
		const nextLastAlert = shouldRemind ? now : existing.last_alert_at;

		await db
			.prepare(
				`UPDATE ops_alert_state
				 SET failure_count = ?, last_alert_at = ?, last_error = ?
				 WHERE key = ?`,
			)
			.bind(failureCount, nextLastAlert, summary, key)
			.run();

		return {
			shouldAlert: shouldRemind,
			kind: shouldRemind ? "reminder" : "suppressed",
			failureCount,
			durationMs,
		};
	} catch (error) {
		console.warn(
			`[OPS_ALERT_STATE] Failed to record outage for ${key}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return { shouldAlert: true, kind: "opened", failureCount: 1, durationMs: 0 };
	}
}

export async function recordOpsRecovery(
	db: D1Database | undefined,
	key: string,
	now = Date.now(),
): Promise<RecoveryTransition> {
	if (!db) {
		return { recovered: false, failureCount: 0, durationMs: 0 };
	}

	try {
		const existing = await db
			.prepare("SELECT first_failed_at, failure_count FROM ops_alert_state WHERE key = ?")
			.bind(key)
			.first<Pick<AlertStateRow, "first_failed_at" | "failure_count">>();

		if (!existing) {
			return { recovered: false, failureCount: 0, durationMs: 0 };
		}

		await db.prepare("DELETE FROM ops_alert_state WHERE key = ?").bind(key).run();
		return {
			recovered: true,
			failureCount: existing.failure_count,
			durationMs: Math.max(0, now - existing.first_failed_at),
		};
	} catch (error) {
		console.warn(
			`[OPS_ALERT_STATE] Failed to clear outage state for ${key}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return { recovered: false, failureCount: 0, durationMs: 0 };
	}
}

export function formatOutageDuration(durationMs: number): string {
	const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const remMinutes = minutes % 60;
	return remMinutes > 0 ? `${hours}h${remMinutes}m` : `${hours}h`;
}
