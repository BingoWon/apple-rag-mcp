import type { AdminStatsQuery } from "../../../../shared/admin-stats";
import { notProbeSql } from "../../../../shared/probe-filter";
import { TOOL_KINDS } from "../../../../shared/tool-activity";

export function activitySource(exclude: boolean | undefined) {
	if (!exclude) return "usage_activity";
	const live = TOOL_KINDS.map(
		(k) =>
			`SELECT coalesce(visitor_key,user_id) user_id,created_at FROM ${k}_logs WHERE ${notProbeSql(`${k}_logs`)}`,
	);
	return (
		"(" +
		[...live, "SELECT visitor_key,day FROM usage_visitors WHERE family!='probe'"].join(
			" UNION ALL ",
		) +
		")"
	);
}

// Model records have no raw user agent. Keep maintenance and unattributed spend visible.
export function modelFilter(query: AdminStatsQuery) {
	return query.exclude_probes
		? `AND (channel IS NULL OR request_id IS NULL OR request_id NOT IN (
 SELECT request_id FROM search_logs WHERE request_id IS NOT NULL AND NOT ${notProbeSql("search_logs")}))`
		: "";
}

export function engagement(db: D1Database, query: AdminStatsQuery, start: string, end: string) {
	const include = (tool: (typeof TOOL_KINDS)[number], alias: "s." | "f." | "") =>
		query.exclude_probes ? ` AND ${notProbeSql(`${tool}_logs`, alias)}` : "";
	const channel = query.channel ? "AND channel=?" : "";
	const values = query.channel ? [query.channel] : [];
	const calls = TOOL_KINDS.map(
		(tool) => `SELECT user_id,visitor_key,channel,outcome,error_code,created_at,
 ${tool === "fetch" ? "1" : "result_count"} AS n FROM ${tool}_logs WHERE created_at<? ${include(tool, "")} ${channel}`,
	).join(" UNION ALL ");
	return db
		.prepare(`WITH calls AS (${calls}), members AS (
 SELECT user_id,visitor_key,min(created_at) first_at FROM calls
 WHERE outcome IN ('success','degraded') AND n>0 AND user_id NOT GLOB 'anon_*'
 GROUP BY user_id,visitor_key)
 SELECT
 (SELECT count(*) FROM calls WHERE created_at>=? AND error_code='RATE_LIMIT_EXCEEDED') limited,
 (SELECT count(*) FROM members u WHERE first_at>=? AND NOT EXISTS(SELECT 1 FROM usage_visitors v WHERE v.visitor_key=u.visitor_key)) activated,
 (SELECT count(*) FROM search_logs s WHERE s.created_at>=? AND s.created_at<? AND s.outcome IN ('success','degraded') AND s.result_count>0
 ${channel} ${include("search", "s.")} AND EXISTS (
 SELECT 1 FROM fetch_logs f WHERE f.visitor_key=s.visitor_key AND f.channel=s.channel
 AND f.outcome IN ('success','degraded') AND f.created_at>s.created_at
 AND f.created_at<=strftime('%Y-%m-%dT%H:%M:%fZ',s.created_at,'+30 minutes')
 AND f.created_at<? ${include("fetch", "f.")})) followups`)
		.bind(...TOOL_KINDS.flatMap(() => [end, ...values]), start, start, start, end, ...values, end);
}

export function funnelCounters(db: D1Database, query: AdminStatsQuery, start: number, end: number) {
	// Historical days cannot be split into hours. Never assign a partial day to a rolling window.
	const rangeStart = Math.ceil(start / 60000) * 60000;
	return db
		.prepare(`SELECT event,
 sum(CASE WHEN starts_at>=? AND (minutes=1 OR starts_at+86400000<=?) THEN count END) total,
 max(CASE WHEN starts_at<? OR (minutes=1440 AND starts_at+86400000>?) THEN 1 ELSE 0 END) partial
 FROM funnel_buckets WHERE starts_at<? AND starts_at+minutes*60000>? ${query.channel ? "AND (channel=? OR (?='mcp' AND channel='oauth'))" : ""}
 GROUP BY event`)
		.bind(
			rangeStart,
			end,
			rangeStart,
			end,
			end,
			start,
			...(query.channel ? [query.channel, query.channel] : []),
		);
}
