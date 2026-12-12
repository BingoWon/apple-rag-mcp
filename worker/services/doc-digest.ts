import type postgres from "postgres";
import { changeNote } from "../../shared/change-note";
import type {
	DigestLocaleContent,
	DigestPeriodType,
	DigestStats,
	DocChangeDigest,
	DocChangeEventItem,
} from "../../shared/doc-updates.js";
import { SITE_ORIGIN } from "../../shared/site.js";
import { submitIndexNow } from "../indexnow.js";
import { frameworkSlug } from "../seo-pages.js";
import { logger } from "../shared/logger.js";
import { openReportDatabase } from "../shared/postgres-client";
import { isTransientPostgresConnectionError } from "../shared/postgres-retry.js";
import type { Env } from "../shared/types.js";
import { writeDigest } from "./digest-model";
import { closedWindow, type DigestWindow } from "./digest-window";

export function buildDeterministicDigest(
	periodType: DigestPeriodType,
	periodKey: string,
	stats: DigestStats,
	events: readonly DocChangeEventItem[],
): { en: DigestLocaleContent; zh: DigestLocaleContent } {
	const topNames = stats.top_frameworks.slice(0, 3).map((f) => f.framework);
	const labelEn = periodType === "weekly" ? `Week ${periodKey}` : periodKey;
	const labelZh = periodType === "weekly" ? `${periodKey} 周报` : `${periodKey} 日报`;

	if (stats.total_events === 0) {
		return {
			en: {
				headline: `Quiet Apple documentation window (${labelEn})`,
				overview: "Apple RAG recorded no documentation changes during this period.",
				strategy_notes: [
					"Check the latest documentation before making migration decisions.",
					"A new batch of pages is checked every five minutes.",
				],
				highlights: [],
				alerts: [],
			},
			zh: {
				headline: `Apple 官方文档平稳期（${labelZh}）`,
				overview: "本周期没有记录到 Apple 官方文档变动。",
				strategy_notes: ["迁移前请核对最新的官方文档。", "系统每 5 分钟检查一批文档。"],
				highlights: [],
				alerts: [],
			},
		};
	}

	const grouped = new Map<string, DocChangeEventItem[]>();
	for (const event of events) {
		const list = grouped.get(event.framework) ?? [];
		list.push(event);
		grouped.set(event.framework, list);
	}

	const highlightsEn = stats.top_frameworks.slice(0, 4).map(({ framework, count }) => {
		const sample = (grouped.get(framework) ?? []).slice(0, 3);
		const titles = sample.map((e) => e.title).join(", ");
		return {
			framework,
			title: `${framework}: ${count} documentation updates`,
			summary: titles
				? `Notable updates include ${titles}.`
				: `${count} pages updated in ${framework}.`,
			urls: sample.map((e) => e.url),
		};
	});

	const highlightsZh = stats.top_frameworks.slice(0, 4).map(({ framework, count }) => {
		const sample = (grouped.get(framework) ?? []).slice(0, 3);
		const titles = sample.map((e) => e.title).join("、");
		return {
			framework,
			title: `${framework} 共捕获 ${count} 处文档变动`,
			summary: titles
				? `重点涉及 ${titles} 等页面更新。`
				: `${framework} 模块本周期有 ${count} 项页面更新。`,
			urls: sample.map((e) => e.url),
		};
	});

	const alertEvents = events
		.filter(
			(e) =>
				e.change_kind === "deprecated" ||
				e.change_kind === "removed" ||
				e.change_kind === "beta_changed",
		)
		.slice(0, 6);

	const alerts = (locale: "en" | "zh") =>
		alertEvents.map((e) => ({
			kind:
				e.change_kind === "deprecated"
					? ("deprecated" as const)
					: e.change_kind === "removed"
						? ("removed" as const)
						: ("beta" as const),
			framework: e.framework,
			title: e.title,
			note: changeNote(e)[locale],
			url: e.url,
		}));
	const addedCount = (stats.by_kind.added ?? 0) + (stats.by_kind.video_added ?? 0);
	const depCount = stats.by_kind.deprecated ?? 0;
	const top = stats.top_frameworks[0];
	const num = (n: number) => n.toLocaleString("en-US");
	const overviewEn = [
		`Apple RAG recorded ${num(stats.total_events)} documentation ${stats.total_events === 1 ? "change" : "changes"} across ${num(stats.frameworks_touched)} ${stats.frameworks_touched === 1 ? "framework" : "frameworks"}.`,
		top && stats.frameworks_touched > 1
			? `${top.framework} accounted for ${num(top.count)} of them.`
			: "",
		addedCount ? `The index gained ${num(addedCount)} ${addedCount === 1 ? "page" : "pages"}.` : "",
		depCount
			? `We found ${num(depCount)} new deprecation ${depCount === 1 ? "notice" : "notices"}.`
			: "",
	]
		.filter(Boolean)
		.join(" ");
	const overviewZh = [
		`本期记录了 ${num(stats.total_events)} 处文档变动，涉及 ${num(stats.frameworks_touched)} 个框架和模块。`,
		top && stats.frameworks_touched > 1
			? `其中 ${top.framework} 有 ${num(top.count)} 处变动。`
			: "",
		addedCount ? `首次收录 ${num(addedCount)} 个页面。` : "",
		depCount ? `检测到 ${num(depCount)} 条新增弃用提示。` : "",
	].join("");

	return {
		en: {
			headline: topNames.length
				? `${topNames.join(", ")} lead ${stats.total_events} Apple doc updates (${labelEn})`
				: `${stats.total_events} Apple documentation updates captured (${labelEn})`,
			overview: overviewEn,
			strategy_notes: [
				topNames.length
					? `Most active modules: ${topNames.join(", ")}.`
					: "Activity distributed across Apple Developer documentation.",
				depCount > 0
					? `${depCount} deprecation notices detected. Review the affected APIs below.`
					: "No new API deprecations flagged in this window.",
			],
			highlights: highlightsEn,
			alerts: alerts("en"),
		},
		zh: {
			headline: topNames.length
				? `${topNames.join("、")} 领衔本周期 ${stats.total_events} 处 Apple 文档更新（${labelZh}）`
				: `本周期共捕获 ${stats.total_events} 处 Apple 官方文档变动（${labelZh}）`,
			overview: overviewZh,
			strategy_notes: [
				topNames.length
					? `当前最活跃的更新模块集中在 ${topNames.join("、")}。`
					: "文档修订分散在多个官方模块中。",
				depCount > 0
					? `本周期发现 ${depCount} 项接口废弃预警，建议优先核对受影响的调用。`
					: "本周期未检测到新增 API 废弃标记。",
			],
			highlights: highlightsZh,
			alerts: alerts("zh"),
		},
	};
}

const MAX_ATTEMPTS = 3;
const DAY = 86_400_000;

async function collectEvidence(sql: postgres.Sql, period: DigestWindow) {
	const { windowStart, windowEnd } = period;
	return sql.begin("isolation level repeatable read read only", async (tx) => {
		const events = await tx<DocChangeEventItem[]>`
			SELECT id::int,url,framework,title,symbol_kind,change_kind,significance,sweep_source,summary,change_flags,
				left(diff_snippet,400) AS diff_snippet,source_modified_at,detected_at
			FROM doc_change_events
			WHERE detected_at >= ${windowStart} AND detected_at < ${windowEnd}
			ORDER BY row_number() OVER(PARTITION BY framework,change_kind ORDER BY
				CASE significance WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,detected_at DESC,id DESC),
				CASE change_kind WHEN 'deprecated' THEN 0 WHEN 'removed' THEN 1 WHEN 'beta_changed' THEN 2 ELSE 3 END,
				CASE significance WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,detected_at DESC,id DESC
			LIMIT 120`;
		const totals = await tx<
			{ framework: string | null; kind: string | null; count: number; high: number }[]
		>`
			SELECT framework,change_kind kind,count(*)::int AS count,
				count(*) FILTER(WHERE significance='high')::int AS high
			FROM doc_change_events
			WHERE detected_at >= ${windowStart} AND detected_at < ${windowEnd}
			GROUP BY GROUPING SETS((),(framework),(change_kind))
			ORDER BY count DESC,framework ASC`;
		const overall = totals.find((row) => !row.framework && !row.kind)!;
		const stats: DigestStats = {
			total_events: overall.count,
			high_significance: overall.high,
			frameworks_touched: totals.filter((r) => r.framework !== null).length,
			by_kind: Object.fromEntries(
				totals.filter((r) => r.kind !== null).map((r) => [r.kind!, r.count]),
			),
			top_frameworks: totals
				.filter((r) => r.framework !== null)
				.slice(0, 12)
				.map((r) => ({ framework: r.framework!, count: r.count })),
		};
		return { stats, events };
	});
}

// The deterministic draft doubles as a renewable, fenced lease. Never hold a
// database transaction open across an inference request.
export async function generateDocDigest(
	env: Env,
	sql: postgres.Sql,
	period: DigestWindow,
	force = false,
) {
	const { periodType, periodKey, windowStart, windowEnd } = period;
	const { stats, events } = await collectEvidence(sql, period);
	const base = buildDeterministicDigest(periodType, periodKey, stats, events);
	const claim = crypto.randomUUID();
	const [job] = await sql<{ generation_attempts: number }[]>`
		INSERT INTO doc_change_digests AS d
			(period_type,period_key,window_start,window_end,status,provider,model,stats,content_en,content_zh,
			claim_id,generation_attempts,retry_at)
		VALUES (${periodType},${periodKey},${windowStart},${windowEnd},'fallback','rules','deterministic',
			${JSON.stringify(stats)}::text::jsonb,${JSON.stringify(base.en)}::text::jsonb,${JSON.stringify(base.zh)}::text::jsonb,
			${claim},1,now()+interval '15 minutes')
		ON CONFLICT(period_type,period_key) DO UPDATE SET claim_id=EXCLUDED.claim_id,
			retry_at=EXCLUDED.retry_at,generation_attempts=CASE WHEN ${force} THEN 1 ELSE d.generation_attempts+1 END
		WHERE (d.claim_id IS NULL OR d.retry_at<=now())
			AND (${force} OR (d.status='fallback' AND d.generation_attempts<${MAX_ATTEMPTS} AND d.retry_at<=now()))
		RETURNING generation_attempts`;
	if (!job) return null;

	const generated = events.length ? await writeDigest(env, sql, period, stats, events, base) : null;
	const content = generated?.content ?? base;
	const error = generated?.error ?? null;
	const ready = !!generated && !error;
	const retry = !!error && error !== "unconfigured" && job.generation_attempts < MAX_ATTEMPTS;
	if (error) logger.warn(`Digest ${periodKey} attempt ${job.generation_attempts}: ${error}`);
	// A failed manual refresh must not overwrite an already published AI brief.
	const [saved] = await sql<DocChangeDigest[]>`
		UPDATE doc_change_digests SET
			claim_id=NULL,last_error=${error},
			retry_at=CASE WHEN NOT ${retry} OR status='ready' THEN NULL
				WHEN ${error?.includes("=budget") ?? false} THEN (date_trunc('day',now() AT TIME ZONE 'UTC')+interval '1 day') AT TIME ZONE 'UTC'
				WHEN generation_attempts=1 THEN now()+interval '1 hour' ELSE now()+interval '6 hours' END,
			window_start=CASE WHEN status='ready' AND NOT ${ready} THEN window_start ELSE ${windowStart} END,
 window_end=CASE WHEN status='ready' AND NOT ${ready} THEN window_end ELSE ${windowEnd} END,
 stats=CASE WHEN status='ready' AND NOT ${ready} THEN stats ELSE ${JSON.stringify(stats)}::text::jsonb END,
			status=CASE WHEN ${ready} THEN 'ready' ELSE status END,
			provider=CASE WHEN ${ready} THEN ${generated?.provider ?? "rules"} ELSE provider END,
			model=CASE WHEN ${ready} THEN ${generated?.model ?? "deterministic"} ELSE model END,
			neurons_estimated=neurons_estimated+${generated?.neuronsUsed ?? 0},
			input_tokens=coalesce(${generated?.inputTokens ?? null},input_tokens),
			output_tokens=coalesce(${generated?.outputTokens ?? null},output_tokens),
			content_en=CASE WHEN status='ready' AND NOT ${ready} THEN content_en ELSE ${JSON.stringify(content.en)}::text::jsonb END,
			content_zh=CASE WHEN status='ready' AND NOT ${ready} THEN content_zh ELSE ${JSON.stringify(content.zh)}::text::jsonb END,
			generated_at=CASE WHEN status='ready' AND NOT ${ready} THEN generated_at ELSE now() END
		WHERE period_type=${periodType} AND period_key=${periodKey} AND claim_id=${claim}
		RETURNING id::int,period_type,period_key,window_start,window_end,status,provider,model,
			neurons_estimated,stats,content_en,content_zh,generated_at`;
	return saved ?? null;
}

export async function nextDigest(
	sql: postgres.Sql,
	scheduledTime: number,
): Promise<DigestWindow | null> {
	const [range] = await sql<
		{ first: Date | null }[]
	>`SELECT min(detected_at) AS first FROM doc_change_events`;
	if (!range?.first) return null;
	const first = range.first.getTime();
	const periods = [
		...Array.from({ length: 5 }, (_, i) => closedWindow("weekly", scheduledTime - i * 7 * DAY)),
		...Array.from({ length: 30 }, (_, i) => closedWindow("daily", scheduledTime - i * DAY)),
	].filter((p) => p.windowEnd.getTime() > first);
	const rows = await sql<{ period_key: string; due: boolean }[]>`SELECT period_key,
		status='fallback' AND retry_at<=now() AND generation_attempts<${MAX_ATTEMPTS} AS due
		FROM doc_change_digests WHERE period_key=ANY(${periods.map((p) => p.periodKey)}::text[])`;
	const existing = new Map(rows.map((r) => [r.period_key, r.due]));
	return (
		periods.find((p) => !existing.has(p.periodKey)) ??
		periods.find((p) => existing.get(p.periodKey)) ??
		null
	);
}

export async function runScheduledDigests(env: Env, scheduledTime: number): Promise<void> {
	const sql = openReportDatabase(env, "digest");
	try {
		const period = await nextDigest(sql, scheduledTime);
		if (!period) return;
		const digest = await generateDocDigest(env, sql, period);
		if (!digest) return;
		await submitIndexNow([
			`${SITE_ORIGIN}/updates`,
			`${SITE_ORIGIN}/updates/digest/${period.periodType}/${period.periodKey}`,
			...digest.stats.top_frameworks
				.slice(0, 5)
				.map(
					(f) =>
						`${SITE_ORIGIN}/updates/framework/${encodeURIComponent(frameworkSlug(f.framework))}`,
				),
		]);
	} catch (error) {
		if (isTransientPostgresConnectionError(error))
			logger.warn("Digest generation deferred (database unavailable).");
		else
			await logger.error(
				`Scheduled digest failed: ${error instanceof Error ? error.message : String(error)}`,
			);
	} finally {
		await sql.end().catch(() => {});
	}
}
