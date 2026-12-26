import { createRoute, z } from "@hono/zod-openapi";
import {
	CLIENT_PAGE_SIZE,
	type ClientPeriod,
	type ClientRow,
	clientDetails,
	clientDimension,
	clientFamily,
	clientPeriod,
	clientReport,
} from "../../../../shared/client-usage.js";
import { notProbeSql } from "../../../../shared/probe-filter";
import { TOOL_KINDS } from "../../../../shared/tool-activity.js";
import { TOOL_CHANNELS, type ToolChannel } from "../../../../shared/tool-channels.js";
import { attributedCalls } from "../../../services/client-attribution";
import { logWindowPredicate, logWindowValues } from "../../utils/activity.js";
import { createOpenAPIApp } from "../../utils/openapi.js";

const app = createOpenAPIApp();
const counts = `coalesce(sum(calls),0) calls,count(DISTINCT account) accounts,coalesce(sum(account_calls),0) account_calls,
 coalesce(sum(calls) FILTER(WHERE tool='search'),0) search,coalesce(sum(calls) FILTER(WHERE tool='browse'),0) browse,
 coalesce(sum(calls) FILTER(WHERE tool='fetch'),0) fetch,coalesce(sum(ok),0) ok,coalesce(sum(limited),0) limited`;

function callSource(period: ClientPeriod, end: string, channel?: ToolChannel) {
	const days = period === "all" ? null : ({ "24h": 1, "7d": 7, "30d": 30 } as const)[period];
	const start = days === null ? null : new Date(Date.parse(end) - days * 86400000).toISOString();
	const predicate = start
		? logWindowPredicate
		: "(julianday(created_at)<julianday(?) OR julianday(created_at) IS NULL)";
	const values = start ? logWindowValues(start, end) : [end];
	if (channel) values.push(channel);
	const union = TOOL_KINDS.map(
		(tool) => `SELECT '${tool}' tool,channel,created_at,user_id,visitor_key,outcome,status_code,
 lower(trim(coalesce(client_name,''))) ua,client_version,reported_client, NOT ${notProbeSql(`${tool}_logs`)} AS is_probe FROM ${tool}_logs
 WHERE ${predicate}${channel ? " AND channel=?" : ""}`,
	).join(" UNION ALL ");
	const sql = attributedCalls(union);
	const params = TOOL_KINDS.flatMap(() => values);
	const archived = start ? "" : " WHERE day < ?" + (channel ? " AND channel=?" : "");
	if (archived) params.push(...values);
	return { start, sql, params, archived };
}

app.openapi(
	createRoute({
		method: "get",
		path: "/",
		summary: "Client attribution across logged tool calls",
		request: { query: z.object({ period: clientPeriod.default("7d") }) },
		responses: {
			200: {
				description: "Distinct account and request counts at each grouping level",
				content: {
					"application/json": {
						schema: z.object({ success: z.literal(true), data: clientReport }),
					},
				},
			},
		},
	}),
	async (c) => {
		const end = new Date(Date.now()).toISOString();
		const { sql, params, start, archived } = callSource(c.req.valid("query").period, end);
		// Identical accounts can use multiple products and channels. Count each level from the same snapshot.
		const history = archived
			? ` UNION ALL SELECT channel,family,tool,NULL,calls,account_calls,ok,limited FROM usage_daily ${archived}
 UNION ALL SELECT channel,family,NULL,visitor_key,0,0,0,0 FROM usage_visitors ${archived} AND channel!=''`
			: "";
		if (archived) params.push(end);
		const { results } = await c.env.DB.prepare(`${sql}, activity AS MATERIALIZED (
 SELECT channel,family,tool,CASE WHEN u.id IS NOT NULL THEN coalesce(visitor_key,u.id) END account,
 1 calls,u.id IS NOT NULL account_calls,coalesce(status_code BETWEEN 200 AND 299,0) ok,coalesce(status_code=429,0) limited
 FROM attributed LEFT JOIN users u ON u.id=attributed.user_id ${history})
 SELECT NULL channel,NULL family,${counts} FROM activity UNION ALL
 SELECT channel,NULL family,${counts} FROM activity GROUP BY channel UNION ALL
 SELECT channel,family,${counts} FROM activity GROUP BY channel,family
 ORDER BY channel,calls DESC,family`)
			.bind(...params)
			.all<ClientRow>();
		c.header("Cache-Control", "private, no-store");
		return c.json({ success: true as const, data: { start, end, rows: results } });
	},
);

const detailQuery = z.object({
	period: clientPeriod,
	end: z.iso
		.datetime()
		.refine((v) => Date.parse(v) <= Date.now() + 60_000, "Window end must not be in the future"),
	channel: z.enum(TOOL_CHANNELS),
	family: clientFamily,
	dimension: clientDimension.default("environment"),
	page: z.coerce.number().int().min(1).max(1000000).default(1),
});
app.openapi(
	createRoute({
		method: "get",
		path: "/breakdown",
		summary: "Paged environments or versions for a reported client",
		request: { query: detailQuery },
		responses: {
			200: {
				description: "Aggregate counts for the selected snapshot",
				content: {
					"application/json": {
						schema: z.object({ success: z.literal(true), data: clientDetails }),
					},
				},
			},
		},
	}),
	async (c) => {
		const q = c.req.valid("query");
		const { sql, params, archived } = callSource(q.period, q.end, q.channel);
		const byVersion = q.dimension === "version";
		const key = byVersion ? "version_label" : "environment";
		const version = byVersion ? "version" : "NULL";
		const history = archived
			? `UNION ALL SELECT family,nullif(${key},''),nullif(${version},''),calls FROM usage_daily ${archived}`
			: "";
		const result = await c.env.DB.prepare(`${sql}, dimensions AS (
 SELECT family,${key} label,${version} version,1 calls FROM attributed ${history}
 ), variants AS (SELECT label,version,sum(calls) calls FROM dimensions WHERE family=? GROUP BY label,version),
 page AS (SELECT * FROM variants ORDER BY calls DESC,label,version LIMIT ? OFFSET ?)
 SELECT page.*, groups_count FROM (SELECT COUNT(*) groups_count FROM variants) LEFT JOIN page ON 1
 ORDER BY calls DESC,label,version`)
			.bind(...params, q.family, CLIENT_PAGE_SIZE, (q.page - 1) * CLIENT_PAGE_SIZE)
			.all<{
				label: string | null;
				version: string | null;
				calls: number | null;
				groups_count: number;
			}>();
		c.header("Cache-Control", "private, no-store");
		return c.json({
			success: true as const,
			data: {
				total: result.results[0]?.groups_count ?? 0,
				rows: result.results.flatMap(({ label, version, calls }) =>
					calls === null ? [] : [{ label, version, calls }],
				),
			},
		});
	},
);
export default app;
