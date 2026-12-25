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

function formatPct(hits: number, total: number): string {
	if (total <= 0) return "—";
	return `${((hits / total) * 100).toFixed(1)}%`;
}

function formatMs(ms: number | null | undefined): string {
	if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
	return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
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
	if (!health) return null;

	const circuits = health.circuits;
	const opsAlerts = health.ops_alerts;
	const healthy = circuits.length === 0 && opsAlerts.length === 0;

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

	if (healthy) {
		return (
			<div className="flex items-center gap-2.5 rounded-xl border border-emerald-500/25 bg-emerald-500/5 px-4 py-2.5 text-xs text-emerald-700 dark:text-emerald-300">
				<IconCircleCheck className="h-4 w-4 shrink-0" />
				<span className="font-medium">{t("admin.health_all_ok")}</span>
			</div>
		);
	}

	return (
		<div className="space-y-2.5">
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
	stats,
	loading,
}: {
	stats: AdminDashboardStats | null;
	loading: boolean;
}) {
	const { t, i18n } = useTranslation();
	const formatCount = (value?: number) =>
		value !== undefined ? value.toLocaleString(i18n.resolvedLanguage) : "—";
	const quality = stats?.search_quality;
	const funnel = stats?.funnel;
	const ev = (name: string) => funnel?.events[name] ?? 0;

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
								<p className="text-xs text-muted">{t("admin.cache_search")}</p>
								<p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
									{formatPct(quality.cache_hits, quality.total_searches)}
								</p>
								<p className="text-[11px] tabular-nums text-muted">
									{formatCount(quality.cache_hits)} / {formatCount(quality.total_searches)}
								</p>
							</div>
							<div className="rounded-lg border border-border bg-surface/40 p-3">
								<p className="text-xs text-muted">{t("admin.cache_fetch")}</p>
								<p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
									{formatPct(quality.fetch_cache_hits, quality.fetch_total)}
								</p>
								<p className="text-[11px] tabular-nums text-muted">
									{formatCount(quality.fetch_cache_hits)} / {formatCount(quality.fetch_total)}
								</p>
							</div>
							<div className="rounded-lg border border-border bg-surface/40 p-3">
								<p className="text-xs text-muted">{t("admin.cache_browse")}</p>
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
									{t("admin.scored_samples", { count: quality.scored_searches })}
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
									{formatCount(quality.low_score_searches)}
								</p>
								<p className="text-[11px] text-muted">{t("admin.low_score_hint")}</p>
							</div>
						</div>

						<div>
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
						<div>
							<p className="mb-2 text-xs font-medium text-muted">{t("admin.funnel_web")}</p>
							<div className="grid grid-cols-3 gap-2">
								{[
									["copy_mcp_prompt", "admin.ev_copy_mcp"],
									["copy_cli_prompt", "admin.ev_copy_cli"],
									["connect_guide_view", "admin.ev_connect_view"],
									["pricing_view", "admin.ev_pricing_view"],
									["upgrade_click", "admin.ev_upgrade_click"],
									["github_star_click", "admin.ev_github_star"],
								].map(([key, label]) => (
									<div key={key} className="rounded-lg border border-border bg-surface/40 p-2.5">
										<p className="truncate text-[11px] text-muted">{t(label)}</p>
										<p className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
											{formatCount(ev(key))}
										</p>
									</div>
								))}
							</div>
						</div>

						<div>
							<p className="mb-2 text-xs font-medium text-muted">{t("admin.funnel_connect")}</p>
							<div className="grid grid-cols-3 gap-2">
								{[
									[funnel.oauth_clients, "admin.ev_oauth_clients", false],
									[ev("oauth_authorize_start"), "admin.ev_oauth_start", false],
									[funnel.oauth_sessions, "admin.ev_oauth_sessions", false],
									[
										ev("oauth_authorize_error") + ev("oauth_token_error"),
										"admin.ev_oauth_errors",
										true,
									],
									[ev("mcp_initialize"), "admin.ev_mcp_init", false],
									[funnel.cli_sessions, "admin.ev_cli_sessions", false],
								].map(([val, label, warn]) => (
									<div
										key={String(label)}
										className="rounded-lg border border-border bg-surface/40 p-2.5"
									>
										<p className="truncate text-[11px] text-muted">{t(String(label))}</p>
										<p
											className={`mt-0.5 text-base font-semibold tabular-nums ${
												warn && Number(val) > 0 ? "text-destructive" : "text-foreground"
											}`}
										>
											{formatCount(Number(val))}
										</p>
									</div>
								))}
							</div>
						</div>

						<div>
							<p className="mb-2 text-xs font-medium text-muted">{t("admin.funnel_convert")}</p>
							<div className="grid grid-cols-4 gap-2">
								{[
									["rate_limit_hit", "admin.ev_rate_limit"],
									["signup_completed", "admin.ev_signup"],
									["checkout_started", "admin.ev_checkout_start"],
									["checkout_completed", "admin.ev_checkout_done"],
								].map(([key, label]) => (
									<div key={key} className="rounded-lg border border-border bg-surface/40 p-2.5">
										<p className="truncate text-[11px] text-muted">{t(label)}</p>
										<p className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
											{formatCount(ev(key))}
										</p>
									</div>
								))}
							</div>
						</div>
					</div>
				)}
			</Card>
		</section>
	);
}
