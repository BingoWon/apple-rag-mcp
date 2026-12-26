import {
	type BillingDestination,
	billingDestination,
	type CollectionHealth,
	collectionHealth,
	collectionIssues,
} from "../../shared/operations";
import { createStripeClient } from "../api/utils/stripe-client";
import { recordOpsOutage, recordOpsRecovery } from "../shared/ops-alert-state";
import { openReportDatabase } from "../shared/postgres-client";
import { sendTelegram } from "../shared/telegram";
import type { Env } from "../shared/types";

async function store(db: D1Database, service: string, payload: unknown, now: number) {
	await db
		.prepare(`INSERT INTO service_health(service,checked_at,payload) VALUES(?,?,?)
 ON CONFLICT(service) DO UPDATE SET checked_at=excluded.checked_at,payload=excluded.payload
 WHERE service_health.checked_at<=excluded.checked_at`)
		.bind(service, now, JSON.stringify(payload))
		.run();
}

// Check configuration only. Never persist endpoint URLs, secrets or customer metadata.
export async function inspectDestination(key: string): Promise<BillingDestination> {
	if (!/^(sk|rk)_live_/.test(key)) return "unverified";
	try {
		const endpoints = await createStripeClient(key).webhookEndpoints.list(
			{ limit: 100 },
			{ timeout: 6000, maxNetworkRetries: 0 },
		);
		let state: BillingDestination = "missing";
		for (const endpoint of endpoints.data) {
			const url = new URL(endpoint.url);
			if (
				url.origin !== "https://apple-rag.com" ||
				url.pathname.replace(/\/$/, "") !== "/api/stripe/webhook"
			)
				continue;
			if (endpoint.status !== "enabled") {
				if (state === "missing") state = "endpoint_disabled";
				continue;
			}
			if (endpoint.enabled_events.some((e) => e === "*" || e === "invoice.paid")) return "enabled";
			state = "event_missing";
		}
		return endpoints.has_more ? "unverified" : state;
	} catch {
		return "unverified";
	}
}

async function monitorBilling(env: Env, now: number) {
	const last = await env.DB.prepare(
		"SELECT checked_at,json_extract(payload,'$') AS status FROM service_health WHERE service='invoice_destination'",
	).first<{ checked_at: number; status: unknown }>();
	if (last && billingDestination.safeParse(last.status).success) {
		const interval = last.status === "enabled" ? 24 : 1;
		if (now - last.checked_at < interval * 3_600_000) return;
	}
	await store(env.DB, "invoice_destination", await inspectDestination(env.STRIPE_SECRET_KEY), now);
}

async function monitorCollection(env: Env, now: number) {
	let data: CollectionHealth | null = null;
	const sql = openReportDatabase(env, "monitor");
	try {
		const [sample] =
			await sql`SELECT checked_at,radar_at,sweep_at,catalog_at,backup_at,radar_runs,sweep_runs,failed_pages,overdue,missing_ticks
  FROM collection_health ORDER BY checked_at DESC LIMIT 1`;
		if (sample)
			data = collectionHealth.parse(
				Object.fromEntries(
					Object.entries(sample).map(([key, value]) => [
						key,
						value instanceof Date ? value.toISOString() : value,
					]),
				),
			);
	} catch {
		console.warn("Collection health sample unavailable");
	} finally {
		await sql.end({ timeout: 1 }).catch(() => {});
	}
	if (data) await store(env.DB, "collection", data, now);
	const issues = collectionIssues(data, now);
	const key = "collector:heartbeat";
	if (issues.length) {
		const detail =
			"Check " + issues.join(", ") + " · last sample " + (data?.checked_at ?? "unavailable");
		const incident = await recordOpsOutage(env.DB, key, detail, { now });
		if (incident.shouldAlert)
			await sendTelegram(env.TELEGRAM_ALERT_BOT_URL, "[COLLECTOR] " + detail);
	} else {
		const state = await recordOpsRecovery(env.DB, key, now);
		if (state.recovered)
			await sendTelegram(
				env.TELEGRAM_ALERT_BOT_URL,
				"[COLLECTOR] Fresh heartbeat, catalog and backup confirmed.",
			);
	}
}

export async function checkServiceHealth(env: Env, now: number) {
	await Promise.all([monitorCollection(env, now), monitorBilling(env, now)]);
}
