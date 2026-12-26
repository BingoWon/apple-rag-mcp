import type { FunnelChannel, FunnelEvent } from "../../shared/funnel-events.js";
import type { WaitUntilContext } from "../services/d1-utils.js";

/** Safely read Hono's executionCtx (which throws when absent in unit tests). */
export function optionalExecutionCtx(c: {
	executionCtx: WaitUntilContext;
}): WaitUntilContext | undefined {
	try {
		return c.executionCtx;
	} catch {
		return undefined;
	}
}

/**
 * Fire-and-forget zero-PII daily funnel counter increment.
 * Never throws or delays the caller.
 */
export function recordFunnelEvent(
	db: D1Database | undefined,
	ctx: WaitUntilContext | undefined,
	event: FunnelEvent,
	channel: FunnelChannel = "web",
	now = Date.now(),
): void {
	if (!db) return;
	const minute = Math.floor(now / 60000) * 60000;
	try {
		const work = Promise.resolve()
			.then(() =>
				db
					.prepare(
						`INSERT INTO funnel_buckets (starts_at,minutes,event,channel,count)
						 VALUES (?, 1, ?, ?, 1)
						 ON CONFLICT(starts_at, minutes, event, channel) DO UPDATE SET count = count + 1`,
					)
					.bind(minute, event, channel)
					.run(),
			)
			.then(() => undefined)
			.catch(() => undefined);
		if (ctx) ctx.waitUntil(work);
	} catch {
		// Telemetry must never disrupt callers.
	}
}
