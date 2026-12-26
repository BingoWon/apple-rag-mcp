import { createRoute, z } from "@hono/zod-openapi";
import type {
	AdminDashboardStats,
	AdminFunnelSummary,
	AdminMetricStats,
	AdminModelCosts,
	AdminModelStageLatency,
	AdminOpenCircuit,
	AdminOpsAlert,
	AdminSearchQuality,
	AdminStatsQuery,
	AdminSystemHealth,
	AdminToolLatency,
	AdminToolLatencySeries,
	ModelCostCategory,
	ModelCostCurrency,
} from "../../../../shared/admin-stats.js";
import { billingDestination, collectionHealth } from "../../../../shared/operations";
import { notProbeSql, type ToolLogTable } from "../../../../shared/probe-filter.js";
import { TOOL_KINDS, type ToolKind } from "../../../../shared/tool-activity.js";
import { TOOL_CHANNELS, type ToolChannel } from "../../../../shared/tool-channels.js";
import { emptyOutcomes, TOOL_OUTCOMES } from "../../../../shared/tool-outcomes.js";
import { MICROSOFT_DECISION_MODEL } from "../../../services/model-contracts.js";
import { logger } from "../../utils/logger";
import { createOpenAPIApp } from "../../utils/openapi";
import { resolveSubscriptionState } from "../../utils/subscription";
import { activitySource, engagement, funnelCounters, modelFilter } from "./insights";

const app = createOpenAPIApp();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OFFSET = 8 * HOUR;
const METRICS = [
	{ key: "users", table: "users" },
	{ key: "tokens", table: "mcp_tokens" },
	{ key: "ips", table: "user_authorized_ips" },
	{ key: "searches", table: "search_logs" },
	{ key: "browses", table: "browse_logs" },
	{ key: "fetches", table: "fetch_logs" },
	{ key: "messages", table: "contact_messages" },
] as const;

function getRange(query: AdminStatsQuery, now: number) {
	const today = Math.floor((now + OFFSET) / DAY) * DAY - OFFSET;
	let start: number;
	let end = now;
	const bucket = query.period === "24h" ? "hour" : "day";
	if (query.period === "custom") {
		if (!query.start || !query.end) throw new Error("Select both start and end dates.");
		start = Date.parse(`${query.start}T00:00:00+08:00`);
		end = Date.parse(`${query.end}T00:00:00+08:00`) + DAY;
		if (start >= end) throw new Error("Start date must not be after end date.");
		if (end - DAY > today) throw new Error("End date must not be in the future.");
		if (end - start > 90 * DAY) throw new Error("Date range must not exceed 90 days.");
		end = Math.min(end, now);
	} else if (query.period === "24h") {
		start = now - DAY;
	} else {
		start = today - (query.period === "7d" ? 6 : 29) * DAY;
	}
	const step = bucket === "hour" ? HOUR : DAY;
	const firstBucket = Math.floor((start + OFFSET) / step) * step - OFFSET;
	return { start, end, bucket, step, firstBucket } as const;
}

const pointSchema = z.object({
	date: z.string(),
	count: z.number(),
	success: z.number().optional(),
	degraded: z.number().optional(),
	no_content: z.number().optional(),
	invalid: z.number().optional(),
	failed: z.number().optional(),
	limited: z.number().optional(),
	cancelled: z.number().optional(),
	unknown: z.number().optional(),
	registered: z.number().optional(),
	anonymous: z.number().optional(),
});
const metricSchema = z.object({
	total: z.number(),
	points: z.array(pointSchema),
	outcomes: z
		.object({
			success: z.number(),
			degraded: z.number(),
			no_content: z.number(),
			invalid: z.number(),
			failed: z.number(),
			limited: z.number(),
			cancelled: z.number(),
			unknown: z.number(),
		})
		.optional(),
	breakdown: z
		.object({
			registered: z.number(),
			anonymous: z.number(),
		})
		.optional(),
});
const modelCostCategory = z.enum(["jev", "microsoft_decision", "embedding", "reranking"]);
const modelCostCurrency = z.enum(["USD", "CNY"]);
const modelCostsSchema = z.object({
	first_recorded_at: z.string().nullable(),
	exchange_rate: z.number().nullable(),
	categories: z.record(
		modelCostCategory,
		z.object({ attempts: z.number(), unpriced_attempts: z.number() }),
	),
	currencies: z.partialRecord(
		modelCostCurrency,
		z.object({
			total_nanos: z.number(),
			categories: z.record(
				modelCostCategory,
				z.object({
					total_nanos: z.number(),
					priced_attempts: z.number(),
					points: z.array(z.object({ date: z.string(), count: z.number().nullable() })),
				}),
			),
		}),
	),
});
const latencyPointSchema = z.object({
	date: z.string(),
	samples: z.number(),
	p50_ms: z.number().nullable(),
	p95_ms: z.number().nullable(),
	avg_ms: z.number().nullable(),
	max_ms: z.number().nullable(),
});
const latencySeriesSchema = z.object({
	samples: z.number(),
	p50_ms: z.number().nullable(),
	p95_ms: z.number().nullable(),
	avg_ms: z.number().nullable(),
	max_ms: z.number().nullable(),
	points: z.array(latencyPointSchema),
});
const modelStageLatencySchema = z.object({
	stage: modelCostCategory,
	scope: z.enum(["search", "collector"]),
	superseded: z.number(),
	cancelled: z.number(),
	provider: z.string(),
	samples: z.number(),
	errors: z.number(),
	p50_ms: z.number().nullable(),
	p95_ms: z.number().nullable(),
	avg_ms: z.number().nullable(),
	max_ms: z.number().nullable(),
});
const healthSchema = z.object({
	collection: collectionHealth.nullable(),
	circuits: z.array(
		z.object({
			provider: z.string(),
			http_status: z.number(),
			detail: z.string(),
			opened_at: z.string(),
			failure_count: z.number(),
			last_probe_at: z.string().nullable(),
			probe_count: z.number(),
		}),
	),
	ops_alerts: z.array(
		z.object({
			key: z.string(),
			status: z.string(),
			first_failed_at: z.string(),
			failure_count: z.number(),
			last_error: z.string().nullable(),
		}),
	),
});
const searchQualitySchema = z.object({
	search_samples: z.number(),
	semantic_lost: z.number(),
	read_followups: z.number(),
	indexed_reads: z.number(),
	official_reads: z.number(),
	extracted_reads: z.number(),
	total_searches: z.number(),
	cache_hits: z.number(),
	fetch_total: z.number(),
	fetch_cache_hits: z.number(),
	browse_total: z.number(),
	browse_cache_hits: z.number(),
	scored_searches: z.number(),
	avg_top1_score: z.number().nullable(),
	low_score_searches: z.number(),
	avg_stages: z.object({
		quota_ms: z.number().nullable(),
		db_ms: z.number().nullable(),
		embed_ms: z.number().nullable(),
		vec_ms: z.number().nullable(),
		rerank_ms: z.number().nullable(),
	}),
});
const funnelSchema = z.object({
	partial: z.boolean(),
	precise_from: z.string().nullable(),
	activated: z.number(),
	events: z.record(z.string(), z.number()),
	oauth_clients: z.number(),
	oauth_sessions: z.number(),
	cli_sessions: z.number(),
});
const errorSchema = z.object({
	success: z.boolean(),
	error: z.object({ code: z.string(), message: z.string() }),
});
const statsRoute = createRoute({
	method: "get",
	path: "/",
	summary: "Get global admin statistics with hourly or daily trends",
	request: {
		query: z.object({
			period: z.enum(["24h", "7d", "30d", "custom"]).optional().default("7d"),
			start: z.iso.date().optional(),
			end: z.iso.date().optional(),
			channel: z.enum(TOOL_CHANNELS).optional(),
			exclude_probes: z
				.enum(["1", "true", "0", "false"])
				.optional()
				.transform((v) => v === "1" || v === "true"),
		}),
	},
	responses: {
		200: {
			description: "Global trends and current paid subscriptions",
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
						data: z.object({
							start: z.string(),
							end: z.string(),
							timezone: z.string(),
							bucket: z.enum(["hour", "day"]),
							generated_at: z.string(),
							model_costs: modelCostsSchema,
							model_latency: z.array(modelStageLatencySchema),
							health: healthSchema,
							search_quality: searchQualitySchema,
							funnel: funnelSchema,
							billing: z.object({
								history_complete: z.boolean(),
								invoice_destination: billingDestination,
								receipt_events: z.number(),
								receipt_matches: z.number(),
								synced_at: z.string().nullable(),
								new_subscribers: metricSchema,
								renewing_subscribers: metricSchema,
								receipts: z.record(z.string(), metricSchema),
							}),
							channels: z.object({ mcp: metricSchema, cli: metricSchema, unknown: metricSchema }),
							latency: z.object({
								search: latencySeriesSchema,
								fetch: latencySeriesSchema,
								browse: latencySeriesSchema,
							}),
							metrics: z.object({
								users: metricSchema,
								tokens: metricSchema,
								ips: metricSchema,
								searches: metricSchema,
								browses: metricSchema,
								fetches: metricSchema,
								messages: metricSchema,
								new_users: metricSchema,
								active_users: metricSchema,
								cumulative_users: metricSchema,
							}),
							subscriptions: z.object({
								total: z.number(),
								paid: z.number(),
								complimentary: z.number(),
								pro: z.number(),
								enterprise: z.number(),
							}),
						}),
					}),
				},
			},
		},
		400: {
			description: "Invalid date range",
			content: { "application/json": { schema: errorSchema } },
		},
		500: {
			description: "Statistics unavailable",
			content: { "application/json": { schema: errorSchema } },
		},
	},
	tags: ["Admin"],
});

app.openapi(statsRoute, async (c) => {
	c.header("Cache-Control", "no-store");
	const now = Date.now();
	const query = c.req.valid("query");
	let range: ReturnType<typeof getRange>;
	try {
		range = getRange(query, now);
	} catch (error) {
		return c.json(
			{
				success: false,
				error: {
					code: "VALIDATION_ERROR",
					message: error instanceof Error ? error.message : "Invalid date range.",
				},
			},
			400,
		);
	}
	try {
		const start = new Date(range.start).toISOString();
		const end = new Date(range.end).toISOString();
		const format = range.bucket === "hour" ? "%Y-%m-%dT%H" : "%Y-%m-%d";
		const statements = METRICS.map(({ key, table }) => {
			const isRequest = key === "searches" || key === "fetches" || key === "browses";
			const probeFilter =
				isRequest && query.exclude_probes ? ` WHERE ${notProbeSql(table as ToolLogTable)}` : "";
			const source =
				isRequest && range.bucket === "day"
					? `(SELECT created_at,channel,outcome,1 calls FROM ${table}${probeFilter}
					UNION ALL SELECT day,channel,outcome,calls FROM usage_daily WHERE tool='${table.split("_")[0]}' ${query.exclude_probes ? "AND family!='probe'" : ""})`
					: isRequest && query.exclude_probes
						? `(SELECT created_at,channel,outcome FROM ${table}${probeFilter})`
						: table;
			const weight = isRequest && range.bucket === "day" ? "calls" : "1";
			const statuses =
				key === "searches" || key === "fetches" || key === "browses"
					? TOOL_OUTCOMES.map(
							(outcome) =>
								`, SUM(CASE WHEN outcome = '${outcome}' THEN ${weight} ELSE 0 END) AS ${outcome}`,
						).join("")
					: "";
			// Date-prefix bounds retain index use; julianday handles both ISO and SQLite timestamps.
			return c.env.DB.prepare(
				`SELECT strftime('${format}', created_at, '+8 hours') AS bucket, SUM(${weight}) AS count ${statuses}${isRequest ? ", channel" : ""}
				 FROM ${source}
				 WHERE created_at >= ? AND created_at < ?
				   AND julianday(created_at) >= julianday(?) AND julianday(created_at) < julianday(?)
				 GROUP BY bucket${isRequest ? ", channel" : ""} ORDER BY bucket`,
			).bind(start.slice(0, 10), new Date(range.end + DAY).toISOString().slice(0, 10), start, end);
		});
		const activity = activitySource(query.exclude_probes);
		const newAnonymousQuery = c.env.DB.prepare(
			`WITH all_logs AS (
				SELECT user_id, created_at FROM ${activity} WHERE user_id LIKE 'anon\\_%' ESCAPE '\\'
			), first_seen AS (
				SELECT user_id, MIN(julianday(created_at)) AS first_seen FROM all_logs GROUP BY user_id
			)
			SELECT CASE
					WHEN julianday(first_seen) < julianday(?) THEN '__before__'
					ELSE strftime('${format}', first_seen, '+8 hours')
				END AS bucket,
				COUNT(*) AS count
			FROM first_seen
			WHERE julianday(first_seen) < julianday(?)
			GROUP BY bucket ORDER BY bucket`,
		).bind(start, end);
		const activeUsersQuery = c.env.DB.prepare(
			`WITH all_logs AS (
				SELECT user_id, created_at FROM ${activity}
				WHERE created_at >= ? AND created_at < ?
				  AND julianday(created_at) >= julianday(?) AND julianday(created_at) < julianday(?)
			)
			SELECT strftime('${format}', created_at, '+8 hours') AS bucket,
				COUNT(DISTINCT CASE WHEN user_id NOT LIKE 'anon\\_%' ESCAPE '\\' THEN user_id END) AS registered,
				COUNT(DISTINCT CASE WHEN user_id LIKE 'anon\\_%' ESCAPE '\\' THEN user_id END) AS anonymous
			FROM all_logs GROUP BY bucket ORDER BY bucket`,
		).bind(start.slice(0, 10), new Date(range.end + DAY).toISOString().slice(0, 10), start, end);
		const activeTotalQuery = c.env.DB.prepare(
			`WITH all_logs AS (
				SELECT user_id, created_at FROM ${activity}
				WHERE created_at >= ? AND created_at < ?
				  AND julianday(created_at) >= julianday(?) AND julianday(created_at) < julianday(?)
			)
			SELECT COUNT(DISTINCT CASE WHEN user_id NOT LIKE 'anon\\_%' ESCAPE '\\' THEN user_id END) AS registered,
				COUNT(DISTINCT CASE WHEN user_id LIKE 'anon\\_%' ESCAPE '\\' THEN user_id END) AS anonymous
			FROM all_logs`,
		).bind(start.slice(0, 10), new Date(range.end + DAY).toISOString().slice(0, 10), start, end);
		const registeredBaselineQuery = c.env.DB.prepare(
			"SELECT COUNT(*) AS count FROM users WHERE julianday(created_at) < julianday(?)",
		).bind(start);
		statements.push(newAnonymousQuery, activeUsersQuery, activeTotalQuery, registeredBaselineQuery);
		statements.push(
			c.env.DB.prepare(`SELECT plan_type,status,payment_type,current_period_end,price,stripe_subscription_id
				 FROM user_subscriptions WHERE status='active' AND plan_type IN ('pro','enterprise')`),
		);
		const results = await c.env.DB.batch<Record<string, unknown>>(statements);
		const metrics = {} as AdminDashboardStats["metrics"];
		const channels: AdminDashboardStats["channels"] = {
			mcp: { total: 0, points: [] },
			cli: { total: 0, points: [] },
			unknown: { total: 0, points: [] },
		};
		const channelBuckets = new Map<string, Record<ToolChannel, number>>();
		const lastBucket =
			range.bucket === "day" && range.end === now
				? Math.floor((now + OFFSET) / DAY) * DAY - OFFSET
				: range.end - 1;
		METRICS.forEach(({ key }, index) => {
			const hasStatus = key === "searches" || key === "fetches" || key === "browses";
			const rows = new Map<string, Record<string, unknown>>();
			for (const row of results[index].results) {
				const bucket = String(row.bucket);
				if (hasStatus) {
					const channel = TOOL_CHANNELS.includes(row.channel as ToolChannel)
						? (row.channel as ToolChannel)
						: "unknown";
					const count = Number(row.count) || 0;
					const counts = channelBuckets.get(bucket) ?? { mcp: 0, cli: 0, unknown: 0 };
					counts[channel] += count;
					channelBuckets.set(bucket, counts);
					channels[channel].total += count;
					if (query.channel && channel !== query.channel) continue;
				}
				const totals = rows.get(bucket) ?? {};
				for (const field of hasStatus ? ["count", ...TOOL_OUTCOMES] : ["count"]) {
					totals[field] = Number(totals[field] ?? 0) + Number(row[field] ?? 0);
				}
				rows.set(bucket, totals);
			}
			const metric: AdminMetricStats = {
				total: 0,
				points: [],
				...(hasStatus ? { outcomes: emptyOutcomes() } : {}),
			};
			for (let timestamp = range.firstBucket; timestamp <= lastBucket; timestamp += range.step) {
				const bucket = new Date(timestamp + OFFSET)
					.toISOString()
					.slice(0, range.bucket === "hour" ? 13 : 10);
				const row = rows.get(bucket);
				const point = { date: new Date(timestamp).toISOString(), count: Number(row?.count) || 0 };
				metric.total += point.count;
				if (metric.outcomes) {
					const outcomes = emptyOutcomes();
					for (const outcome of TOOL_OUTCOMES) {
						outcomes[outcome] = Number(row?.[outcome]) || 0;
						metric.outcomes[outcome] += outcomes[outcome];
					}
					metric.points.push({ ...point, ...outcomes });
				} else {
					metric.points.push(point);
				}
			}
			metrics[key] = metric;
		});
		const pointBucket = (date: string) =>
			new Date(Date.parse(date) + OFFSET).toISOString().slice(0, range.bucket === "hour" ? 13 : 10);
		for (const channel of TOOL_CHANNELS) {
			channels[channel].points = metrics.searches.points.map((point) => ({
				date: point.date,
				count: channelBuckets.get(pointBucket(point.date))?.[channel] ?? 0,
			}));
		}
		const newAnonymousRows = new Map(
			results[METRICS.length].results.map((row) => [String(row.bucket), row]),
		);
		const newUsers: AdminMetricStats = {
			total: metrics.users.total,
			points: [],
			breakdown: { registered: metrics.users.total, anonymous: 0 },
		};
		for (const point of metrics.users.points) {
			const row = newAnonymousRows.get(pointBucket(point.date));
			const anonymous = Number(row?.count) || 0;
			newUsers.total += anonymous;
			newUsers.breakdown!.anonymous += anonymous;
			newUsers.points.push({
				...point,
				count: point.count + anonymous,
				registered: point.count,
				anonymous,
			});
		}
		metrics.new_users = newUsers;
		const registeredBaseline = Number(results[METRICS.length + 3].results[0]?.count) || 0;
		const anonymousBaseline = Number(newAnonymousRows.get("__before__")?.count) || 0;
		let registeredTotal = registeredBaseline;
		let anonymousTotal = anonymousBaseline;
		const cumulativePoints = newUsers.points.map((point) => {
			registeredTotal += point.registered ?? 0;
			anonymousTotal += point.anonymous ?? 0;
			return {
				date: point.date,
				count: registeredTotal + anonymousTotal,
				registered: registeredTotal,
				anonymous: anonymousTotal,
			};
		});
		metrics.cumulative_users = {
			total: registeredTotal + anonymousTotal,
			points: cumulativePoints,
			breakdown: { registered: registeredTotal, anonymous: anonymousTotal },
		};

		const activeRows = new Map(
			results[METRICS.length + 1].results.map((row) => [String(row.bucket), row]),
		);
		const activePoints: AdminMetricStats["points"] = [];
		for (let timestamp = range.firstBucket; timestamp <= lastBucket; timestamp += range.step) {
			const bucket = new Date(timestamp + OFFSET)
				.toISOString()
				.slice(0, range.bucket === "hour" ? 13 : 10);
			const row = activeRows.get(bucket);
			const registered = Number(row?.registered) || 0;
			const anonymous = Number(row?.anonymous) || 0;
			activePoints.push({
				date: new Date(timestamp).toISOString(),
				count: registered + anonymous,
				registered,
				anonymous,
			});
		}
		const activeTotal = results[METRICS.length + 2].results[0];
		metrics.active_users = {
			total: (Number(activeTotal?.registered) || 0) + (Number(activeTotal?.anonymous) || 0),
			points: activePoints,
			breakdown: {
				registered: Number(activeTotal?.registered) || 0,
				anonymous: Number(activeTotal?.anonymous) || 0,
			},
		};

		const subscriptions = { total: 0, paid: 0, complimentary: 0, pro: 0, enterprise: 0 };
		for (const row of results[METRICS.length + 4].results) {
			const { effectivePlan, entitlementSource } = resolveSubscriptionState(row, now);
			if (effectivePlan === "hobby") continue;
			subscriptions.total++;
			if (entitlementSource === "complimentary") subscriptions.complimentary++;
			else {
				subscriptions.paid++;
				subscriptions[effectivePlan]++;
			}
		}
		const filterModels = modelFilter(query);
		const modelCostQuery = c.env.DB.prepare(
			`SELECT strftime('${format}', created_at, '+8 hours') AS bucket,
			        CASE WHEN model = ? THEN 'microsoft_decision' ELSE category END AS cost_category, currency, COUNT(*) AS attempts, COUNT(cost_nanos) AS priced_attempts,
			        SUM(cost_nanos) AS cost_nanos
			 FROM model_usage_events WHERE created_at >= ? AND created_at < ? ${filterModels}
			 ${query.channel ? "AND channel = ?" : ""}
			 GROUP BY bucket, cost_category, currency`,
		).bind(MICROSOFT_DECISION_MODEL, start, end, ...(query.channel ? [query.channel] : []));
		const latencyTableMap: Record<ToolKind, ToolLogTable> = {
			search: "search_logs",
			browse: "browse_logs",
			fetch: "fetch_logs",
		};
		const latencyStartBound = start.slice(0, 10);
		const latencyEndBound = new Date(range.end + DAY).toISOString().slice(0, 10);
		const latencyQueries = TOOL_KINDS.map((tool) => {
			const table = latencyTableMap[tool];
			const probeClause = query.exclude_probes ? `AND ${notProbeSql(table)}` : "";
			return c.env.DB.prepare(
				`WITH samples AS (
					SELECT strftime('${format}', created_at, '+8 hours') AS bucket, response_time_ms AS ms
					FROM ${table}
					WHERE created_at >= ? AND created_at < ?
					  AND julianday(created_at) >= julianday(?) AND julianday(created_at) < julianday(?)
					  AND outcome IN ('success', 'degraded')
					  AND response_time_ms IS NOT NULL
					  AND response_time_ms > 0
					  ${probeClause}
					  ${query.channel ? "AND channel = ?" : ""}
				),
				by_bucket AS (
					SELECT bucket, ms,
						ROW_NUMBER() OVER (PARTITION BY bucket ORDER BY ms) AS rn,
						COUNT(*) OVER (PARTITION BY bucket) AS cnt
					FROM samples
				),
				overall AS (
					SELECT '__total__' AS bucket, ms,
						ROW_NUMBER() OVER (ORDER BY ms) AS rn,
						COUNT(*) OVER () AS cnt
					FROM samples
				)
				SELECT bucket, MAX(cnt) AS samples, ROUND(AVG(ms)) AS avg_ms, MAX(ms) AS max_ms,
					MAX(CASE WHEN rn = CAST((cnt + 1) / 2 AS INTEGER) THEN ms END) AS p50_ms,
					MAX(CASE WHEN rn = MIN(cnt, MAX(1, CAST((cnt * 95 + 99) / 100 AS INTEGER))) THEN ms END) AS p95_ms
				FROM by_bucket GROUP BY bucket
				UNION ALL
				SELECT bucket, MAX(cnt) AS samples, ROUND(AVG(ms)) AS avg_ms, MAX(ms) AS max_ms,
					MAX(CASE WHEN rn = CAST((cnt + 1) / 2 AS INTEGER) THEN ms END) AS p50_ms,
					MAX(CASE WHEN rn = MIN(cnt, MAX(1, CAST((cnt * 95 + 99) / 100 AS INTEGER))) THEN ms END) AS p95_ms
				FROM overall GROUP BY bucket`,
			).bind(
				latencyStartBound,
				latencyEndBound,
				start,
				end,
				...(query.channel ? [query.channel] : []),
			);
		});
		const modelLatencyQuery = c.env.DB.prepare(
			`WITH samples AS (
  SELECT CASE WHEN model=? THEN 'microsoft_decision' ELSE category END stage,
   coalesce(provider,CASE WHEN model=? THEN 'microsoft' WHEN category='jev' THEN 'typesafe' WHEN category='reranking' THEN 'deepinfra' ELSE 'unknown' END) provider,
   CASE WHEN channel IS NULL THEN 'collector' ELSE 'search' END scope,elapsed_ms ms,attempt_outcome,
   CASE WHEN attempt_outcome IN ('superseded','cancelled') THEN 0 ELSE 1 END completed
  FROM model_usage_events WHERE created_at>=? AND created_at<? AND elapsed_ms>=0
  ${filterModels} ${query.channel ? "AND channel=?" : ""}
 ), ranked AS (
 SELECT *,ROW_NUMBER() OVER(PARTITION BY stage,provider,scope ORDER BY completed DESC,ms) rn,
  sum(completed) OVER(PARTITION BY stage,provider,scope) cnt FROM samples)
 SELECT stage,provider,scope,max(cnt) samples,
 count(*) FILTER(WHERE attempt_outcome='superseded') superseded,
 count(*) FILTER(WHERE attempt_outcome='cancelled') cancelled,
 count(*) FILTER(WHERE completed=1 AND attempt_outcome<>'success') errors,
 round(avg(ms) FILTER(WHERE completed=1)) avg_ms,max(ms) FILTER(WHERE completed=1) max_ms,
 max(ms) FILTER(WHERE completed=1 AND rn=(cnt+1)/2) p50_ms,
 max(ms) FILTER(WHERE completed=1 AND rn=(cnt*95+99)/100) p95_ms
 FROM ranked GROUP BY stage,provider,scope ORDER BY scope DESC,stage,samples DESC`,
		).bind(
			MICROSOFT_DECISION_MODEL,
			MICROSOFT_DECISION_MODEL,
			start,
			end,
			...(query.channel ? [query.channel] : []),
		);
		const searchProbeClause = query.exclude_probes ? `AND ${notProbeSql("search_logs")}` : "";
		const fetchProbeClause = query.exclude_probes ? `AND ${notProbeSql("fetch_logs")}` : "";
		const browseProbeClause = query.exclude_probes ? `AND ${notProbeSql("browse_logs")}` : "";
		const channelClause = query.channel ? "AND channel = ?" : "";
		const channelBind = query.channel ? [query.channel] : [];
		const [
			receipts,
			billingPeople,
			billingTotals,
			billingSync,
			modelRows,
			modelCoverage,
			modelLatencyRows,
			opsAlertRows,
			searchQualityRows,
			fetchCacheRows,
			browseCacheRows,
			funnelEventRows,
			connectionCounts,
			engagementRows,
			monitorRows,
			receiptEvents,
			...latencyResults
		] = await c.env.DB.batch<Record<string, unknown>>([
			c.env.DB.prepare(
				`SELECT strftime('${format}',paid_at,'+8 hours') AS bucket, currency, SUM(amount_paid) AS amount FROM subscription_receipts WHERE paid_at >= ? AND paid_at < ? GROUP BY bucket,currency`,
			).bind(start, end),
			c.env.DB.prepare(
				`SELECT strftime('${format}',paid_at,'+8 hours') AS bucket, billing_reason, COUNT(DISTINCT customer_key) AS count FROM subscription_receipts WHERE paid_at >= ? AND paid_at < ? GROUP BY bucket,billing_reason`,
			).bind(start, end),
			c.env.DB.prepare(
				`SELECT billing_reason,COUNT(DISTINCT customer_key) AS count FROM subscription_receipts WHERE paid_at >= ? AND paid_at < ? GROUP BY billing_reason`,
			).bind(start, end),
			c.env.DB.prepare("SELECT completed_at FROM billing_history_sync WHERE id=1"),
			modelCostQuery,
			c.env.DB.prepare("SELECT MIN(created_at) AS first_recorded_at FROM model_usage_events"),
			modelLatencyQuery,
			c.env.DB.prepare(
				"SELECT key, status, first_failed_at, last_alert_at, failure_count, last_error FROM ops_alert_state ORDER BY first_failed_at ASC",
			),
			c.env.DB.prepare(
				`SELECT
					COUNT(*) AS total_searches, count(timing_ms) AS search_samples,count(*) FILTER(WHERE instr(error_code,'SEMANTIC_UNAVAILABLE')>0) AS semantic_lost,
					SUM(CASE WHEN cache_hit = 1 AND timing_ms IS NOT NULL THEN 1 ELSE 0 END) AS cache_hits,
					SUM(CASE WHEN decision_score IS NOT NULL THEN 1 ELSE 0 END) AS scored_searches,
					ROUND(AVG(decision_score), 3) AS avg_top1_score,
					SUM(CASE WHEN decision_score IS NOT NULL AND decision_score < 1.5 THEN 1 ELSE 0 END) AS low_score_searches,
					ROUND(AVG(CASE WHEN timing_ms IS NOT NULL THEN CAST(json_extract(timing_ms, '$.quota') AS REAL) END)) AS quota_ms,
					ROUND(AVG(CASE WHEN timing_ms IS NOT NULL THEN CAST(COALESCE(json_extract(timing_ms, '$.kw'), json_extract(timing_ms, '$.db')) AS REAL) END)) AS db_ms,
					ROUND(AVG(CASE WHEN timing_ms IS NOT NULL THEN CAST(json_extract(timing_ms, '$.embed') AS REAL) END)) AS embed_ms,
					ROUND(AVG(CASE WHEN timing_ms IS NOT NULL THEN CAST(json_extract(timing_ms, '$.vec') AS REAL) END)) AS vec_ms,
					ROUND(AVG(CASE WHEN timing_ms IS NOT NULL THEN CAST(json_extract(timing_ms, '$.rerank') AS REAL) END)) AS rerank_ms
				FROM (SELECT *,CASE WHEN coalesce(error_code,'') NOT LIKE '%RERANKER_FALLBACK%' AND coalesce(error_code,'') NOT LIKE '%RERANKING_UNAVAILABLE%' THEN top1_score END AS decision_score FROM search_logs)
 WHERE created_at >= ? AND created_at < ?
				  AND outcome IN ('success', 'degraded')
				  ${searchProbeClause}
				  ${channelClause}`,
			).bind(start, end, ...channelBind),
			c.env.DB.prepare(
				`SELECT COUNT(*) AS total, count(*) FILTER(WHERE cache_hit=1) AS cache_hits,
 count(*) FILTER(WHERE provider='index') indexed_reads,count(*) FILTER(WHERE provider IN ('apple_http','apple_json')) official_reads,count(*) FILTER(WHERE provider='firecrawl') extracted_reads
 FROM fetch_logs
				WHERE created_at >= ? AND created_at < ?
				  AND outcome IN ('success', 'degraded')
				  ${fetchProbeClause}
				  ${channelClause}`,
			).bind(start, end, ...channelBind),
			c.env.DB.prepare(
				`SELECT COUNT(*) AS total, SUM(CASE WHEN cache_hit = 1 THEN 1 ELSE 0 END) AS cache_hits
				FROM browse_logs WHERE timing_ms IS NOT NULL AND created_at >= ? AND created_at < ?
				  AND outcome IN ('success', 'degraded')
				  ${browseProbeClause}
				  ${channelClause}`,
			).bind(start, end, ...channelBind),
			funnelCounters(c.env.DB, query, range.start, range.end),
			c.env.DB.prepare(
				`SELECT
					(SELECT COUNT(*) FROM mcp_oauth_clients) AS oauth_clients,
					(SELECT COUNT(*) FROM mcp_oauth_sessions WHERE revoked_at IS NULL AND expires_at > ?) AS oauth_sessions,
					(SELECT COUNT(*) FROM cli_sessions WHERE revoked_at IS NULL AND expires_at > ?) AS cli_sessions,
 (SELECT MIN(starts_at) FROM funnel_buckets WHERE minutes=1) AS precise_from`,
			).bind(now, now),
			engagement(c.env.DB, query, start, end),
			c.env.DB.prepare("SELECT service,payload,checked_at FROM service_health"),
			c.env.DB.prepare(`SELECT count(*) n,count(*) FILTER(WHERE EXISTS(
 SELECT 1 FROM stripe_events e WHERE e.event_type='invoice.paid' AND e.object_id=r.invoice_id)) matched
 FROM subscription_receipts r WHERE r.paid_at>=? AND r.paid_at<?`).bind(start, end),
			...latencyQueries,
		]);
		const timelineDates = metrics.searches.points.map(({ date }) => date);
		const latency = Object.fromEntries(
			TOOL_KINDS.map((tool, index) => [
				tool,
				summarizeToolLatency(latencyResults[index]?.results ?? [], timelineDates, pointBucket),
			]),
		) as AdminToolLatency;
		const modelCosts = summarizeModelCosts(
			modelRows.results,
			modelCoverage.results[0]?.first_recorded_at,
			timelineDates,
			pointBucket,
			Number(c.env.MODEL_COST_CNY_PER_USD),
		);
		const monitor = (key: string) => {
			const row = monitorRows.results.find((r) => r.service === key);
			return row && now - Number(row.checked_at) < 26 * HOUR
				? JSON.parse(String(row.payload))
				: null;
		};
		const billing: AdminDashboardStats["billing"] = {
			invoice_destination: billingDestination
				.catch("unverified")
				.parse(monitor("invoice_destination")),
			receipt_events: Number(receiptEvents.results[0]?.n ?? 0),
			receipt_matches: Number(receiptEvents.results[0]?.matched ?? 0),
			history_complete: billingSync.results.length > 0,
			synced_at: billingSync.results[0]?.completed_at
				? String(billingSync.results[0].completed_at)
				: null,
			new_subscribers: { total: 0, points: [] },
			renewing_subscribers: { total: 0, points: [] },
			receipts: {},
		};
		for (const [key, reason] of [
			["new_subscribers", "subscription_create"],
			["renewing_subscribers", "subscription_cycle"],
		] as const) {
			billing[key].total = Number(
				billingTotals.results.find((row) => row.billing_reason === reason)?.count ?? 0,
			);
			billing[key].points = metrics.searches.points.map((point) => ({
				date: point.date,
				count: Number(
					billingPeople.results.find(
						(row) => row.bucket === pointBucket(point.date) && row.billing_reason === reason,
					)?.count ?? 0,
				),
			}));
		}
		for (const row of receipts.results) {
			const currency = String(row.currency);
			billing.receipts[currency] ??= {
				total: 0,
				points: metrics.searches.points.map((point) => ({ date: point.date, count: 0 })),
			};
			billing.receipts[currency].total += Number(row.amount);
			const point = billing.receipts[currency].points.find(
				(point) => pointBucket(point.date) === row.bucket,
			);
			if (point) point.count += Number(row.amount);
		}
		const modelLatency: AdminModelStageLatency[] = (modelLatencyRows?.results ?? [])
			.filter((row) =>
				["jev", "microsoft_decision", "embedding", "reranking"].includes(String(row.stage)),
			)
			.map((row) => ({
				stage: row.stage as ModelCostCategory,
				scope: row.scope === "collector" ? "collector" : "search",
				superseded: Number(row.superseded) || 0,
				cancelled: Number(row.cancelled) || 0,
				provider: String(row.provider ?? "unknown"),
				samples: Number(row.samples) || 0,
				errors: Number(row.errors) || 0,
				p50_ms: nullableLatency(row.p50_ms),
				p95_ms: nullableLatency(row.p95_ms),
				avg_ms: nullableLatency(row.avg_ms),
				max_ms: nullableLatency(row.max_ms),
			}));
		const circuits: AdminOpenCircuit[] = [];
		const opsAlerts: AdminOpsAlert[] = [];
		for (const row of opsAlertRows?.results ?? []) {
			const key = String(row.key ?? "");
			const openedMs = Number(row.first_failed_at) || now;
			const failureCount = Number(row.failure_count) || 1;
			if (key.startsWith("circuit:") && String(row.status) === "open") {
				let parsed: {
					httpStatus?: number;
					detail?: string;
					lastProbeAt?: number;
					probeCount?: number;
				} = {};
				try {
					if (typeof row.last_error === "string") parsed = JSON.parse(row.last_error);
				} catch {
					parsed = { detail: String(row.last_error ?? "") };
				}
				circuits.push({
					provider: key.slice("circuit:".length),
					http_status: typeof parsed.httpStatus === "number" ? parsed.httpStatus : 402,
					detail: typeof parsed.detail === "string" ? parsed.detail : "",
					opened_at: new Date(openedMs).toISOString(),
					failure_count: failureCount,
					last_probe_at:
						typeof parsed.lastProbeAt === "number" && parsed.lastProbeAt > 0
							? new Date(parsed.lastProbeAt).toISOString()
							: null,
					probe_count: typeof parsed.probeCount === "number" ? parsed.probeCount : 0,
				});
			} else if (key) {
				opsAlerts.push({
					key,
					status: String(row.status ?? "outage"),
					first_failed_at: new Date(openedMs).toISOString(),
					failure_count: failureCount,
					last_error: row.last_error == null ? null : String(row.last_error),
				});
			}
		}
		const health: AdminSystemHealth = {
			circuits,
			ops_alerts: opsAlerts,
			collection: collectionHealth.nullable().catch(null).parse(monitor("collection")),
		};

		const sqRow = searchQualityRows?.results?.[0] ?? {};
		const fcRow = fetchCacheRows?.results?.[0] ?? {};
		const bcRow = browseCacheRows?.results?.[0] ?? {};
		const avgTop1Raw = sqRow.avg_top1_score;
		const engagementRow = engagementRows.results[0];
		const searchQuality: AdminSearchQuality = {
			search_samples: Number(sqRow.search_samples) || 0,
			semantic_lost: Number(sqRow.semantic_lost) || 0,
			read_followups: Number(engagementRow?.followups) || 0,
			indexed_reads: Number(fcRow.indexed_reads) || 0,
			official_reads: Number(fcRow.official_reads) || 0,
			extracted_reads: Number(fcRow.extracted_reads) || 0,
			total_searches: Number(sqRow.total_searches) || 0,
			cache_hits: Number(sqRow.cache_hits) || 0,
			fetch_total: Number(fcRow.total) || 0,
			fetch_cache_hits: Number(fcRow.cache_hits) || 0,
			browse_total: Number(bcRow.total) || 0,
			browse_cache_hits: Number(bcRow.cache_hits) || 0,
			scored_searches: Number(sqRow.scored_searches) || 0,
			avg_top1_score:
				avgTop1Raw !== null && avgTop1Raw !== undefined && Number.isFinite(Number(avgTop1Raw))
					? Number(avgTop1Raw)
					: null,
			low_score_searches: Number(sqRow.low_score_searches) || 0,
			avg_stages: {
				quota_ms: nullableLatency(sqRow.quota_ms),
				db_ms: nullableLatency(sqRow.db_ms),
				embed_ms: nullableLatency(sqRow.embed_ms),
				vec_ms: nullableLatency(sqRow.vec_ms),
				rerank_ms: nullableLatency(sqRow.rerank_ms),
			},
		};

		const funnelEvents: Record<string, number> = {};
		for (const row of funnelEventRows?.results ?? []) {
			const name = String(row.event ?? "");
			if (name && row.total != null) funnelEvents[name] = Number(row.total) || 0;
		}
		const connRow = connectionCounts?.results?.[0] ?? {};
		funnelEvents.rate_limit_hit = Number(engagementRow?.limited) || 0;
		const funnel: AdminFunnelSummary = {
			activated: Number(engagementRow?.activated) || 0,
			partial: funnelEventRows.results.some((r) => Number(r.partial) > 0),
			precise_from: connRow.precise_from
				? new Date(Number(connRow.precise_from)).toISOString()
				: null,
			events: funnelEvents,
			oauth_clients: Number(connRow.oauth_clients) || 0,
			oauth_sessions: Number(connRow.oauth_sessions) || 0,
			cli_sessions: Number(connRow.cli_sessions) || 0,
		};

		const data: AdminDashboardStats = {
			billing,
			model_costs: modelCosts,
			model_latency: modelLatency,
			health,
			search_quality: searchQuality,
			funnel,
			start,
			end,
			timezone: "Asia/Singapore",
			bucket: range.bucket,
			generated_at: new Date(now).toISOString(),
			metrics,
			channels,
			latency,
			subscriptions,
		};
		return c.json({ success: true, data }, 200);
	} catch (error) {
		await logger.error(
			`Admin statistics failed: ${error instanceof Error ? error.message : "Unknown error"}`,
		);
		return c.json(
			{
				success: false,
				error: { code: "FETCH_FAILED", message: "Unable to load admin statistics." },
			},
			500,
		);
	}
});

function summarizeModelCosts(
	rows: Record<string, unknown>[],
	firstRecordedAt: unknown,
	dates: string[],
	pointBucket: (date: string) => string,
	exchangeRate: number,
): AdminModelCosts {
	const categories: AdminModelCosts["categories"] = {
		jev: { attempts: 0, unpriced_attempts: 0 },
		microsoft_decision: { attempts: 0, unpriced_attempts: 0 },
		embedding: { attempts: 0, unpriced_attempts: 0 },
		reranking: { attempts: 0, unpriced_attempts: 0 },
	};
	const currencies: AdminModelCosts["currencies"] = {};
	const firstRecorded = typeof firstRecordedAt === "string" ? firstRecordedAt : null;
	const firstBucket = firstRecorded ? pointBucket(firstRecorded) : null;
	const bucketIndices = new Map(dates.map((date, index) => [pointBucket(date), index]));
	const series = () => ({
		total_nanos: 0,
		priced_attempts: 0,
		points: dates.map((date) => ({
			date,
			count: firstBucket && pointBucket(date) >= firstBucket ? 0 : null,
		})),
	});
	for (const row of rows) {
		const category = row.cost_category as ModelCostCategory;
		if (!Object.hasOwn(categories, category)) continue;
		const attempts = Number(row.attempts);
		const pricedAttempts = Number(row.priced_attempts);
		categories[category].attempts += attempts;
		categories[category].unpriced_attempts += attempts - pricedAttempts;
		if (row.cost_nanos == null) continue;
		const currency = row.currency as ModelCostCurrency;
		if (currency !== "USD" && currency !== "CNY") continue;
		currencies[currency] ??= {
			total_nanos: 0,
			categories: {
				jev: series(),
				microsoft_decision: series(),
				embedding: series(),
				reranking: series(),
			},
		};
		const totals = currencies[currency];
		const cost = Number(row.cost_nanos);
		const metric = totals.categories[category];
		totals.total_nanos += cost;
		metric.total_nanos += cost;
		metric.priced_attempts += pricedAttempts;
		const index = bucketIndices.get(String(row.bucket));
		if (index !== undefined) metric.points[index].count = cost;
	}
	return {
		first_recorded_at: firstRecorded,
		exchange_rate: Number.isFinite(exchangeRate) && exchangeRate > 0 ? exchangeRate : null,
		categories,
		currencies,
	};
}

function nullableLatency(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

function summarizeToolLatency(
	rows: Record<string, unknown>[],
	dates: string[],
	pointBucket: (date: string) => string,
): AdminToolLatencySeries {
	let overall: Record<string, unknown> | undefined;
	const byBucket = new Map<string, Record<string, unknown>>();
	for (const row of rows) {
		const key = String(row.bucket);
		if (key === "__total__") overall = row;
		else byBucket.set(key, row);
	}
	return {
		samples: Number(overall?.samples) || 0,
		p50_ms: nullableLatency(overall?.p50_ms),
		p95_ms: nullableLatency(overall?.p95_ms),
		avg_ms: nullableLatency(overall?.avg_ms),
		max_ms: nullableLatency(overall?.max_ms),
		points: dates.map((date) => {
			const row = byBucket.get(pointBucket(date));
			return {
				date,
				samples: Number(row?.samples) || 0,
				p50_ms: nullableLatency(row?.p50_ms),
				p95_ms: nullableLatency(row?.p95_ms),
				avg_ms: nullableLatency(row?.avg_ms),
				max_ms: nullableLatency(row?.max_ms),
			};
		}),
	};
}

export default app;
