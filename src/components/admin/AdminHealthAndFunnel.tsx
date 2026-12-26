import {
	IconAlertTriangle,
	IconCircleCheck,
	IconFilter,
	IconRefresh,
	IconRotateClockwise,
	IconSparkles,
} from "@tabler/icons-react";
import { useState } from "react";
import toast from "react-hot-toast";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { formatAdminDateTime } from "@/lib/admin-utils";
import { api } from "@/lib/api";
import type { AdminDashboardStats } from "@/types";
import { collectionIssues } from "../../../shared/operations";

function formatPct(hits: number, total: number): string {
	if (total <= 0) return "—";
	return `${((hits / total) * 100).toFixed(1)}%`;
}

function formatMs(ms: number | null | undefined): string {
	if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
	return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function CollectionStatus({ stats }: { stats: AdminDashboardStats }) {
	const { t } = useTranslation();
	const data = stats.health.collection;
	const issues = collectionIssues(data, Date.parse(stats.generated_at));
	const stamp = (value?: string | null) => (value ? formatAdminDateTime(value).slice(5, 16) : "—");
	const runs = (n: number) => t("admin.monitor_runs", { n });
	const rows = [
		[t("admin.monitor_radar"), stamp(data?.radar_at), data ? runs(data.radar_runs) : "—"],
		[t("admin.monitor_sweep"), stamp(data?.sweep_at), data ? runs(data.sweep_runs) : "—"],
		[t("admin.monitor_catalog"), stamp(data?.catalog_at), t("admin.monitor_catalog_period")],
		[t("admin.monitor_backup"), stamp(data?.backup_at), t("admin.monitor_backup_period")],
	];
	return (
		<Card className="space-y-3 p-4">
			<div className="flex flex-wrap items-center justify-between gap-2 text-xs">
				<h2 className="font-semibold text-foreground">{t("admin.monitor_heading")}</h2>
				<span className="text-muted">
					{t("admin.monitor_at", { time: stamp(data?.checked_at) })}
				</span>
			</div>
			<dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
				{rows.map(([label, value, detail]) => (
					<div key={label} className="space-y-0.5">
						<dt className="text-xs text-muted">{label}</dt>
						<dd className="font-medium tabular-nums">{value}</dd>
						<dd className="text-xs tabular-nums text-muted">{detail}</dd>
					</div>
				))}
			</dl>
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-2 text-xs">
				{issues.length > 0 ? (
					<span
						role="status"
						className="flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-400"
					>
						<IconAlertTriangle className="h-4 w-4" />
						{issues.map((k) => t(`admin.monitor_problem_${k}`)).join(" · ")}
					</span>
				) : stats.health.circuits.length === 0 && stats.health.ops_alerts.length === 0 ? (
					<span className="flex items-center gap-1.5 text-emerald-700 dark:text-emerald-300">
						<IconCircleCheck className="h-4 w-4" />
						{t("admin.health_all_ok")}
					</span>
				) : null}
				{data && (
					<span className="text-muted">
						{t("admin.monitor_counts", {
							overdue: data.overdue,
							failures: data.failed_pages,
							missed: data.missing_ticks,
						})}
					</span>
				)}
			</div>
		</Card>
	);
}

export function AdminHealthStrip({
	stats,
	onRefresh,
}: {
	stats: AdminDashboardStats | null;
	onRefresh: () => void;
}) {
	const { t } = useTranslation();
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const health = stats?.health;
	if (!stats || !health) return null;

	const circuits = health.circuits;
	const opsAlerts = health.ops_alerts;

	const runAction = async (provider: string, action: "probe" | "reset") => {
		const id = `${provider}:${action}`;
		setBusyKey(id);
		try {
			const res = await api.probeAdminCircuits({ provider, action });
			if (!res.success) throw new Error("Action failed");
			if (action === "reset") {
				toast.success(t("admin.circuit_reset_ok", { provider }));
			} else {
				const first = res.data?.results?.[0];
				if (first?.action === "recovered") {
					toast.success(t("admin.circuit_recovered_ok", { provider }));
				} else {
					toast(
						t("admin.circuit_still_open", {
							provider,
							status: first?.httpStatus ?? "error",
						}),
					);
				}
			}
			onRefresh();
		} catch {
			toast.error(t("admin.circuit_action_failed"));
		} finally {
			setBusyKey(null);
		}
	};

	return (
		<div className="space-y-2.5">
			<CollectionStatus stats={stats} />
			{circuits.map((circuit) => (
				<div
					key={circuit.provider}
					className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-500/8 px-4 py-3 text-sm"
				>
					<div className="min-w-0 flex-1 space-y-1">
						<div className="flex flex-wrap items-center gap-2">
							<IconAlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
							<span className="font-semibold text-foreground">{circuit.provider}</span>
							<span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-xs font-medium tabular-nums text-amber-700 dark:text-amber-300">
								HTTP {circuit.http_status}
							</span>
							<span className="text-xs text-muted">
								{t("admin.circuit_opened_meta", {
									opened: formatAdminDateTime(circuit.opened_at),
									probes: circuit.probe_count,
								})}
							</span>
						</div>
						{circuit.detail && (
							<p className="truncate text-xs text-muted" title={circuit.detail}>
								{circuit.detail}
							</p>
						)}
					</div>
					<div className="flex shrink-0 items-center gap-2">
						<Button
							size="sm"
							variant="secondary"
							disabled={busyKey !== null}
							onClick={() => runAction(circuit.provider, "probe")}
							className="gap-1.5"
						>
							<IconRefresh
								className={`h-3.5 w-3.5 ${busyKey === `${circuit.provider}:probe` ? "animate-spin" : ""}`}
							/>
							{t("admin.circuit_probe_now")}
						</Button>
						<Button
							size="sm"
							variant="outline"
							disabled={busyKey !== null}
							onClick={() => runAction(circuit.provider, "reset")}
							className="gap-1.5"
						>
							<IconRotateClockwise className="h-3.5 w-3.5" />
							{t("admin.circuit_reset")}
						</Button>
					</div>
				</div>
			))}
			{opsAlerts.map((alert) => (
				<div
					key={alert.key}
					className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/35 bg-destructive/8 px-4 py-3 text-sm"
				>
					<div className="min-w-0 space-y-0.5">
						<div className="flex items-center gap-2">
							<IconAlertTriangle className="h-4 w-4 shrink-0 text-destructive" />
							<span className="font-semibold text-foreground">{alert.key}</span>
							<span className="text-xs text-muted">
								{t("admin.ops_alert_meta", {
									since: formatAdminDateTime(alert.first_failed_at),
									count: alert.failure_count,
								})}
							</span>
						</div>
						{alert.last_error && (
							<p className="truncate text-xs text-muted" title={alert.last_error}>
								{alert.last_error}
							</p>
						)}
					</div>
				</div>
			))}
		</div>
	);
}

export function AdminInsightsSection({
	channel,
	stats,
	loading,
}: {
	channel?: string;
	stats: AdminDashboardStats | null;
	loading: boolean;
}) {
	const { t, i18n } = useTranslation();
	const formatCount = (value?: number) =>
		value !== undefined ? value.toLocaleString(i18n.resolvedLanguage) : "—";
	const quality = stats?.search_quality;
	const funnel = stats?.funnel;
	const ev = (name: string) =>
		funnel?.events[name] ?? (funnel?.partial || !funnel?.precise_from ? undefined : 0);
	type Metric = [string, number | undefined];
	const counters = (items: Metric[]) => (
		<dl className="grid grid-cols-2 gap-x-4 sm:grid-cols-3">
			{items.map(([label, n]) => (
				<div className="min-w-0 border-t border-border py-2" key={label}>
					<dt className="text-xs text-muted">{label}</dt>
					<dd className="mt-1 font-semibold tabular-nums">{formatCount(n)}</dd>
				</div>
			))}
		</dl>
	);

	const connectionEvents: Metric[] = [];
	if (channel !== "cli") {
		const authorization = ev("oauth_authorize_error");
		const token = ev("oauth_token_error");
		connectionEvents.push(
			[t("admin.ev_mcp_init"), ev("mcp_initialize")],
			[t("admin.ev_list"), ev("mcp_tools_list")],
			[t("admin.ev_oauth_start"), ev("oauth_authorize_start")],
			[t("admin.ev_approve"), ev("oauth_approve")],
			[t("admin.ev_refresh"), ev("oauth_refresh")],
			[
				t("admin.ev_oauth_errors"),
				authorization == null && token == null ? undefined : (authorization ?? 0) + (token ?? 0),
			],
		);
	}
	if (channel !== "mcp")
		connectionEvents.push(
			[t("admin.ev_cli_start"), ev("cli_auth_start")],
			[t("admin.ev_cli_done"), ev("cli_auth_complete")],
		);
	connectionEvents.push(
		[t("admin.ev_rate_limit"), funnel?.events.rate_limit_hit],
		[t("admin.ev_activated"), funnel?.activated],
	);
	if (!channel)
		connectionEvents.push(
			[t("admin.ev_signup"), stats?.metrics.users.total],
			[t("admin.ev_checkout_start"), ev("checkout_started")],
		);
	const stageItems: Array<{ key: string; label: string; ms: number | null | undefined }> = [
		{ key: "quota", label: t("admin.stage_quota"), ms: quality?.avg_stages.quota_ms },
		{ key: "db", label: t("admin.stage_db"), ms: quality?.avg_stages.db_ms },
		{ key: "embed", label: t("admin.stage_embed"), ms: quality?.avg_stages.embed_ms },
		{ key: "vec", label: t("admin.stage_vec"), ms: quality?.avg_stages.vec_ms },
		{ key: "rerank", label: t("admin.stage_rerank"), ms: quality?.avg_stages.rerank_ms },
	];

	return (
		<section className="grid gap-4 lg:grid-cols-2">
			<h2 className="text-lg font-semibold text-foreground lg:col-span-2">
				{t("admin.insights_title")}
			</h2>

			<Card className="min-w-0 p-4 md:p-5">
				<div className="flex items-center gap-2">
					<IconSparkles className="h-4 w-4 shrink-0 text-brand" />
					<h3 className="text-sm font-semibold text-foreground">{t("admin.quality_title")}</h3>
				</div>
				<p className="mt-1 text-xs text-muted">{t("admin.quality_subtitle")}</p>

				{!quality ? (
					<div className="mt-6 text-xs text-muted">
						{t(loading ? "admin.stats_loading" : "admin.stats_unavailable")}
					</div>
				) : (
					<div className="mt-4 space-y-4">
						<div className="grid grid-cols-3 gap-2.5">
							<div className="rounded-lg border border-border bg-surface/40 p-3">
								<p className="block min-h-8 text-xs text-muted sm:min-h-0">
									{t("admin.cache_search")}
								</p>
								<p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
									{formatPct(quality.cache_hits, quality.search_samples)}
								</p>
								<p className="text-[11px] tabular-nums text-muted">
									{formatCount(quality.cache_hits)} / {formatCount(quality.search_samples)}
								</p>
							</div>
							<div className="rounded-lg border border-border bg-surface/40 p-3">
								<p className="block min-h-8 text-xs text-muted sm:min-h-0">
									{t("admin.cache_fetch")}
								</p>
								<p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
									{formatPct(quality.fetch_cache_hits, quality.fetch_total)}
								</p>
								<p className="text-[11px] tabular-nums text-muted">
									{formatCount(quality.fetch_cache_hits)} / {formatCount(quality.fetch_total)}
								</p>
							</div>
							<div className="rounded-lg border border-border bg-surface/40 p-3">
								<p className="block min-h-8 text-xs text-muted sm:min-h-0">
									{t("admin.cache_browse")}
								</p>
								<p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
									{formatPct(quality.browse_cache_hits, quality.browse_total)}
								</p>
								<p className="text-[11px] tabular-nums text-muted">
									{formatCount(quality.browse_cache_hits)} / {formatCount(quality.browse_total)}
								</p>
							</div>
						</div>

						<div className="grid grid-cols-2 gap-2.5">
							<div className="rounded-lg border border-border bg-surface/40 p-3">
								<p className="text-xs text-muted">{t("admin.avg_top1_score")}</p>
								<p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
									{quality.avg_top1_score != null
										? `${quality.avg_top1_score.toFixed(2)} / 3`
										: "—"}
								</p>
								<p className="text-[11px] tabular-nums text-muted">
									{t("admin.scored_samples", {
										scored: quality.scored_searches,
										total: quality.total_searches,
									})}
								</p>
							</div>
							<div className="rounded-lg border border-border bg-surface/40 p-3">
								<p className="text-xs text-muted">{t("admin.low_score_queries")}</p>
								<p
									className={`mt-1 text-lg font-semibold tabular-nums ${
										quality.low_score_searches > 0
											? "text-amber-600 dark:text-amber-400"
											: "text-foreground"
									}`}
								>
									{quality.scored_searches ? formatCount(quality.low_score_searches) : "—"}
								</p>
								<p className="text-[11px] text-muted">{t("admin.low_score_hint")}</p>
							</div>
						</div>

						<div>
							{counters([
								[t("admin.lost_semantics"), quality.semantic_lost],
								[t("admin.read_followups"), quality.read_followups],
								[t("admin.search_samples"), quality.search_samples],
								[t("admin.read_index"), quality.indexed_reads],
								[t("admin.read_apple"), quality.official_reads],
								[t("admin.read_external"), quality.extracted_reads],
							])}
							<p className="mb-4 text-[11px] leading-4 text-muted">{t("admin.followup_note")}</p>
							<p className="mb-2 text-xs font-medium text-muted">{t("admin.stage_waterfall")}</p>
							<div className="flex flex-wrap gap-2">
								{stageItems.map((stage) => (
									<div
										key={stage.key}
										className="rounded-md border border-border bg-card px-2.5 py-1.5 text-xs tabular-nums"
									>
										<span className="text-muted">{stage.label}: </span>
										<span className="font-medium text-foreground">{formatMs(stage.ms)}</span>
									</div>
								))}
							</div>
						</div>
					</div>
				)}
			</Card>

			<Card className="min-w-0 p-4 md:p-5">
				<div className="flex items-center gap-2">
					<IconFilter className="h-4 w-4 shrink-0 text-brand" />
					<h3 className="text-sm font-semibold text-foreground">{t("admin.funnel_title")}</h3>
				</div>
				<p className="mt-1 text-xs text-muted">{t("admin.funnel_subtitle")}</p>

				{!funnel ? (
					<div className="mt-6 text-xs text-muted">
						{t(loading ? "admin.stats_loading" : "admin.stats_unavailable")}
					</div>
				) : (
					<div className="mt-4 space-y-4">
						{(funnel.partial ||
							!funnel.precise_from ||
							(stats && Date.parse(stats.start) < Date.parse(funnel.precise_from))) && (
							<p className="text-xs text-amber-700 dark:text-amber-400">
								{t("admin.partial_history", { date: formatAdminDateTime(funnel.precise_from) })}
							</p>
						)}
						{!channel && (
							<div>
								<p className="mb-2 text-xs font-medium">{t("admin.funnel_web")}</p>
								{counters([
									[t("admin.ev_connect_view"), ev("connect_guide_view")],
									[t("admin.ev_copy_mcp"), ev("copy_mcp_prompt")],
									[t("admin.ev_copy_cli"), ev("copy_cli_prompt")],
									[t("admin.ev_pricing_view"), ev("pricing_view")],
									[t("admin.ev_upgrade_click"), ev("upgrade_click")],
									[t("admin.ev_github_star"), ev("github_star_click")],
								])}
							</div>
						)}
						<div>
							<p className="mb-2 text-xs font-medium">{t("admin.funnel_connect")}</p>
							{counters(connectionEvents)}
						</div>
						<p className="text-xs text-muted">{t("admin.activation_note")}</p>
						<div>
							<p className="mb-2 text-xs font-medium">{t("admin.connections_now")}</p>
							{counters([
								[t("admin.ev_oauth_clients"), funnel.oauth_clients],
								[t("admin.ev_oauth_sessions"), funnel.oauth_sessions],
								[t("admin.ev_cli_sessions"), funnel.cli_sessions],
							])}
						</div>
					</div>
				)}
			</Card>
		</section>
	);
}
