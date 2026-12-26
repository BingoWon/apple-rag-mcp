import { IconArrowUpRight, IconGauge } from "@tabler/icons-react";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import type { AdminDashboardStats, ModelCostCategory } from "@/types";
import { TOOL_KINDS, type ToolKind } from "../../../shared/tool-activity";
import { type ChartSeries, SvgChart } from "../charts/SvgChart";
import { buildTrendBuckets } from "../charts/TrendChart";
import { TOOL_COLORS } from "../charts/tool-series";
import { Card } from "../ui/Card";

type LatencyMetric = "p50_ms" | "p95_ms" | "avg_ms";

const METRIC_OPTIONS: ReadonlyArray<{ key: LatencyMetric; labelKey: string; color: string }> = [
	{ key: "p50_ms", labelKey: "admin.latency_p50", color: "#22c55e" },
	{ key: "avg_ms", labelKey: "admin.latency_avg", color: "#3b82f6" },
	{ key: "p95_ms", labelKey: "admin.latency_p95", color: "#f59e0b" },
];

const P95_THRESHOLDS: Record<ToolKind, { warn: number; slow: number }> = {
	search: { warn: 3500, slow: 6000 },
	fetch: { warn: 1500, slow: 3500 },
	browse: { warn: 1000, slow: 2500 },
};

const MODEL_STAGE_LABELS: Record<ModelCostCategory, string> = {
	embedding: "admin.model_stage_embedding",
	jev: "admin.model_stage_jev",
	microsoft_decision: "admin.model_stage_microsoft_decision",
	reranking: "admin.model_stage_reranking",
};

const PROVIDER_LABELS: Record<string, string> = {
	deepinfra: "DeepInfra",
	siliconflow: "SiliconFlow",
	typesafe: "TypeSafe",
	zenmux: "ZenMux",
	microsoft: "Microsoft",
};

function formatLatency(ms: number | null | undefined, compact = false): string {
	if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
	if (ms < 1000) return `${Math.round(ms)} ms`;
	const seconds = ms / 1000;
	return `${seconds.toFixed(compact ? (seconds >= 10 ? 0 : 1) : 2)} s`;
}

function latencyTone(tool: ToolKind, p95: number | null | undefined): string {
	if (p95 === null || p95 === undefined) return "text-muted";
	const { warn, slow } = P95_THRESHOLDS[tool];
	if (p95 >= slow) return "text-destructive";
	if (p95 >= warn) return "text-amber-600 dark:text-amber-400";
	return "text-emerald-600 dark:text-emerald-400";
}

export function ToolLatencyCard({
	stats,
	loading,
	detailQuery,
}: {
	stats: AdminDashboardStats | null;
	loading: boolean;
	detailQuery: string;
}) {
	const { t, i18n } = useTranslation();
	const locale = i18n.resolvedLanguage?.startsWith("zh") ? "zh-CN" : "en";
	const [selectedTool, setSelectedTool] = useState<ToolKind | null>(null);
	const [metric, setMetric] = useState<LatencyMetric>("p50_ms");

	const latency = stats?.latency;
	const totalSamples = latency
		? TOOL_KINDS.reduce((sum, kind) => sum + latency[kind].samples, 0)
		: 0;
	const activeSeries = selectedTool && latency ? latency[selectedTool] : null;
	const hasChartData = activeSeries ? activeSeries.samples > 0 : totalSamples > 0;

	const timeline = useMemo(
		() => latency?.search.points ?? latency?.fetch.points ?? latency?.browse.points ?? [],
		[latency],
	);

	const buckets = useMemo(
		() => buildTrendBuckets(timeline, stats?.bucket ?? "day", locale),
		[timeline, stats?.bucket, locale],
	);

	const series: ChartSeries[] = useMemo(() => {
		if (!latency) return [];
		if (selectedTool) {
			const toolSeries = latency[selectedTool];
			return METRIC_OPTIONS.map((option) => ({
				name: t(option.labelKey),
				color: option.color,
				data: toolSeries.points.map((point) => point[option.key]),
			}));
		}
		return TOOL_KINDS.map((kind) => ({
			name: t(`activity.${kind}`),
			color: TOOL_COLORS[kind],
			data: latency[kind].points.map((point) => point[metric]),
		}));
	}, [latency, selectedTool, metric, t]);

	const formatAxisValue = useCallback((value: number) => formatLatency(value, true), []);
	const formatTooltipValue = useCallback((value: number | null) => formatLatency(value, false), []);

	const formatCount = (value?: number) =>
		value === undefined ? "—" : value.toLocaleString(i18n.resolvedLanguage);

	return (
		<Card className="min-w-0 p-4 md:p-5 lg:col-span-2">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="min-w-0">
					<h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
						<IconGauge className="h-4 w-4 shrink-0 text-brand" />
						{t("admin.latency_title")}
						{activeSeries && (
							<span className="text-xs font-medium text-brand">
								· {t(`activity.${selectedTool}`)}
							</span>
						)}
					</h3>
					<p className="mt-1 text-xs text-muted">
						{selectedTool
							? t("admin.latency_tool_subtitle", { tool: t(`activity.${selectedTool}`) })
							: t("admin.latency_compare_subtitle")}
					</p>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					{!selectedTool && (
						<fieldset
							aria-label={t("admin.latency_metric_group")}
							className="inline-flex rounded-md border border-border bg-surface/60 p-0.5"
						>
							{METRIC_OPTIONS.map((option) => {
								const active = metric === option.key;
								return (
									<button
										key={option.key}
										type="button"
										aria-pressed={active}
										onClick={() => setMetric(option.key)}
										className={`rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-brand ${
											active
												? "bg-card text-foreground shadow-xs"
												: "text-muted hover:text-foreground"
										}`}
									>
										{t(option.labelKey)}
									</button>
								);
							})}
						</fieldset>
					)}
					<button
						type="button"
						aria-pressed={!selectedTool}
						onClick={() => setSelectedTool(null)}
						className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted transition-colors aria-pressed:border-brand/40 aria-pressed:text-brand hover:text-brand focus-visible:outline-2 focus-visible:outline-brand"
					>
						{t("activity.all_tools")}
					</button>
				</div>
			</div>

			<div className="mt-3 min-w-0" style={{ height: 240 }}>
				{stats && hasChartData ? (
					<SvgChart
						type="line"
						buckets={buckets}
						series={series}
						height={240}
						strokeWidth={2.25}
						showLegend
						showExport
						exportFilename={
							selectedTool ? `latency-${selectedTool}.csv` : `latency-tools-${metric}.csv`
						}
						ariaLabel={t("admin.latency_title")}
						formatAxisValue={formatAxisValue}
						formatTooltipValue={formatTooltipValue}
					/>
				) : (
					<div className="grid h-full place-items-center text-xs text-muted">
						{t(
							loading
								? "admin.stats_loading"
								: stats
									? "admin.latency_empty"
									: "admin.stats_unavailable",
						)}
					</div>
				)}
			</div>

			<div className="mt-4 overflow-x-auto border-t border-border pt-3">
				<table className="w-full text-right text-xs tabular-nums">
					<thead className="border-b border-border text-muted">
						<tr>
							<th scope="col" className="py-2 text-left font-medium">
								{t("activity.tool")}
							</th>
							<th scope="col" className="py-2 font-medium">
								{t("admin.latency_samples")}
							</th>
							<th scope="col" className="py-2 font-medium">
								{t("admin.latency_p50")}
							</th>
							<th scope="col" className="py-2 font-medium">
								{t("admin.latency_p95")}
							</th>
							<th scope="col" className="py-2 font-medium">
								{t("admin.latency_avg")}
							</th>
							<th scope="col" className="py-2 font-medium">
								{t("admin.latency_max")}
							</th>
							<th scope="col" className="py-2 font-medium">
								{t("activity.logs")}
							</th>
						</tr>
					</thead>
					<tbody>
						{TOOL_KINDS.map((kind) => {
							const item = latency?.[kind];
							return (
								<tr key={kind} className="border-b border-border last:border-0">
									<th scope="row" className="text-left">
										<button
											type="button"
											aria-pressed={selectedTool === kind}
											onClick={() => setSelectedTool((current) => (current === kind ? null : kind))}
											className="inline-flex min-h-10 items-center gap-1.5 rounded text-left font-medium text-foreground aria-pressed:text-brand hover:text-brand focus-visible:outline-2 focus-visible:outline-brand"
										>
											<span
												className="size-2 shrink-0 rounded-full"
												style={{ background: TOOL_COLORS[kind] }}
											/>
											{t(`activity.${kind}`)}
										</button>
									</th>
									<td className="text-muted">{formatCount(item?.samples)}</td>
									<td className="font-medium text-foreground">{formatLatency(item?.p50_ms)}</td>
									<td className={`font-semibold ${latencyTone(kind, item?.p95_ms)}`}>
										{formatLatency(item?.p95_ms)}
									</td>
									<td className="text-foreground">{formatLatency(item?.avg_ms)}</td>
									<td className="text-muted">{formatLatency(item?.max_ms)}</td>
									<td>
										<Link
											className="inline-flex min-h-10 min-w-8 items-center justify-end rounded text-brand focus-visible:outline-2 focus-visible:outline-brand"
											aria-label={t("activity.open_logs", { tool: t(`activity.${kind}`) })}
											to={`/admin/${kind}-logs${detailQuery ? `?${detailQuery}` : ""}`}
										>
											<IconArrowUpRight className="size-4" />
										</Link>
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			</div>

			<p className="mt-2 text-xs leading-5 text-muted">{t("admin.latency_note")}</p>

			{stats && stats.model_latency.length > 0 && (
				<div className="mt-4 overflow-x-auto border-t border-border pt-4">
					<div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
						<h4 className="text-xs font-semibold text-foreground">
							{t("admin.model_latency_title")}
						</h4>
						<p className="text-xs text-muted">{t("admin.model_latency_subtitle")}</p>
					</div>
					<table className="w-full text-right text-xs tabular-nums">
						<thead className="border-b border-border text-muted">
							<tr>
								<th scope="col" className="py-2 text-left font-medium">
									{t("admin.model_stage")}
								</th>
								<th scope="col" className="py-2 text-left font-medium">
									{t("admin.model_provider")}
								</th>
								<th scope="col" className="py-2 font-medium">
									{t("admin.latency_samples")}
								</th>
								<th scope="col" className="py-2 font-medium">
									{t("admin.model_error_rate")}
								</th>
								<th scope="col" className="py-2 font-medium">
									{t("admin.latency_p50")}
								</th>
								<th scope="col" className="py-2 font-medium">
									{t("admin.latency_p95")}
								</th>
								<th scope="col" className="py-2 font-medium">
									{t("admin.latency_avg")}
								</th>
							</tr>
						</thead>
						<tbody>
							{stats.model_latency.map((row) => {
								const errRate = row.samples > 0 ? (row.errors / row.samples) * 100 : 0;
								return (
									<tr
										key={`${row.scope}:${row.stage}:${row.provider}`}
										className="border-b border-border last:border-0"
									>
										<th scope="row" className="py-2.5 text-left font-medium text-foreground">
											{t(MODEL_STAGE_LABELS[row.stage])}
											<span className="block text-[11px] font-normal text-muted">
												{t(
													row.scope === "collector"
														? "admin.stage_collector"
														: "admin.stage_search",
												)}
											</span>
										</th>
										<td className="py-2.5 text-left text-muted">
											{PROVIDER_LABELS[row.provider] ?? row.provider}
										</td>
										<td className="text-muted">
											{formatCount(row.samples)}
											{(row.superseded > 0 || row.cancelled > 0) && (
												<span className="block whitespace-nowrap text-[11px]">
													{t("admin.attempt_stopped", {
														race: row.superseded,
														user: row.cancelled,
													})}
												</span>
											)}
										</td>
										<td
											className={
												errRate >= 10
													? "font-medium text-destructive"
													: errRate > 0
														? "text-amber-600 dark:text-amber-400"
														: "text-muted"
											}
										>
											{row.samples === 0
												? "—"
												: row.errors > 0
													? `${errRate.toFixed(1)}% (${formatCount(row.errors)})`
													: "0%"}
										</td>
										<td className="font-medium text-foreground">{formatLatency(row.p50_ms)}</td>
										<td className="font-semibold text-foreground">{formatLatency(row.p95_ms)}</td>
										<td className="text-muted">{formatLatency(row.avg_ms)}</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}
		</Card>
	);
}
