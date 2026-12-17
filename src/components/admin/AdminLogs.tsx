import {
	IconAdjustmentsHorizontal,
	IconFilter,
	IconRefresh,
	IconSearch,
} from "@tabler/icons-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { DataTable, type DataTableColumn } from "@/components/ui/DataTable";
import { useAdminLogs } from "@/hooks/useAdminLogs";
import { formatAdminDateTime, formatAdminResponseTime } from "@/lib/admin-utils";
import type { AdminLog, AdminLogFilters, AdminLogKind } from "@/types/admin-logs";
import { TOOL_OUTCOMES } from "../../../shared/tool-outcomes";
import { AdminPagedList } from "./AdminPagedList";
import { AdminUserLabel } from "./AdminUserLabel";
import { LogDetails } from "./LogDetails";
import { LogOutcome } from "./LogOutcome";

const fieldClass =
	"h-9 min-w-0 rounded-md border border-border bg-background px-3 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-brand";
export function AdminLogs({ kind }: { kind: AdminLogKind }) {
	const { t } = useTranslation();
	const logs = useAdminLogs(kind);
	const [selected, setSelected] = useState<AdminLog | null>(null);
	const [rangeError, setRangeError] = useState(false);
	const filters = logs.query.filters;
	const hasSecondaryFilters = Boolean(
		filters.start ||
			filters.end ||
			filters.channel ||
			filters.reason ||
			filters.source ||
			filters.provider ||
			filters.cache,
	);
	const [moreOpen, setMoreOpen] = useState(hasSecondaryFilters);
	useEffect(() => {
		if (hasSecondaryFilters) setMoreOpen(true);
	}, [hasSecondaryFilters]);
	const detailTrigger = useRef<HTMLButtonElement | null>(null);
	const columns = useMemo<DataTableColumn<AdminLog>[]>(
		() => [
			{
				key: "created_at",
				label: `${t("admin.col_created")} · UTC+8`,
				width: 176,
				render: (value) => (
					<span className="whitespace-nowrap font-mono text-xs">
						{formatAdminDateTime(value as string)}
					</span>
				),
			},
			{
				key: kind !== "search" ? "requested_url" : "requested_query",
				label: t(kind !== "search" ? "admin.col_url" : "admin.col_query"),
				width: 400,
				render: (value, row) => (
					<div>
						<button
							type="button"
							onClick={(event) => {
								detailTrigger.current = event.currentTarget;
								setSelected(row);
							}}
							className="block w-full min-w-0 rounded text-left text-sm text-brand hover:underline focus-visible:outline-2 focus-visible:outline-brand"
							aria-label={t("admin.open_log", { value: String(value || "—").slice(0, 120) })}
						>
							<span className="block truncate">{String(value || "—")}</span>
						</button>
						<div className="mt-1 text-xs text-subtle">
							<AdminUserLabel user={row.user} />
						</div>
					</div>
				),
			},
			{
				key: "channel",
				label: t("admin.col_channel"),
				width: 100,
				render: (_, row) => <Badge variant="outline">{t(`admin.channel_${row.channel}`)}</Badge>,
			},
			{
				key: "outcome",
				label: t("admin.col_outcome"),
				width: 130,
				render: (_, row) => <LogOutcome outcome={row.outcome} />,
			},
			{
				key: "response_time_ms",
				label: t("admin.col_time_s"),
				width: 90,
				render: (value) => (
					<span className="font-mono text-xs">
						{formatAdminResponseTime(value as number | null)}
					</span>
				),
			},
			...(kind === "fetch"
				? [
						{
							key: "content_source",
							label: t("admin.col_source"),
							width: 150,
							render: (_: unknown, row: AdminLog) => (
								<div>
									<span>{row.content_source ? t(`admin.source_${row.content_source}`) : "—"}</span>
									<span className="mt-1 block text-xs text-subtle">
										{row.provider
											? t(`admin.provider_${row.provider}`, { defaultValue: row.provider })
											: "—"}
									</span>
								</div>
							),
						},
					]
				: [{ key: "result_count", label: t("admin.col_results"), width: 90 }]),
			{
				key: "details",
				label: t("admin.details"),
				width: 80,
				render: (_, row) => (
					<Button
						variant="secondary"
						size="sm"
						onClick={(event) => {
							detailTrigger.current = event.currentTarget;
							setSelected(row);
						}}
						aria-label={t("admin.open_log", {
							value: (row.requested_url || row.requested_query || row.id).slice(0, 120),
						})}
					>
						{t("admin.details")}
					</Button>
				),
			},
		],
		[kind, t],
	);
	const select = (name: string, label: string, options: { value: string; label: string }[]) => (
		<label
			className={
				name === "outcome"
					? "flex items-center gap-2 text-xs text-subtle"
					: "min-w-0 space-y-1 text-xs text-subtle"
			}
		>
			<span className="block">{label}</span>
			<select
				name={name}
				defaultValue={filters[name as keyof AdminLogFilters] || ""}
				className={name === "outcome" ? fieldClass : `${fieldClass} w-full`}
			>
				<option value="">{t("admin.all")}</option>
				{options.map((o) => (
					<option key={o.value} value={o.value}>
						{o.label}
					</option>
				))}
			</select>
		</label>
	);
	return (
		<div className="flex h-full min-w-0 flex-col gap-4">
			<header className="flex items-start justify-between gap-3">
				<div className="min-w-0 flex-1">
					<h1 className="text-xl font-semibold tracking-tight">{t(`admin.${kind}_logs`)}</h1>
					<p className="mt-1 text-sm text-subtle">{t("admin.log_list_desc")}</p>
					{(filters.from || filters.to) && (
						<p className="mt-1 text-xs text-subtle">
							{t("admin.stats_exact_range", {
								start: filters.from ? formatAdminDateTime(filters.from) : "—",
								end: filters.to ? formatAdminDateTime(filters.to) : "—",
							})}
						</p>
					)}
				</div>
				<Button onClick={logs.refresh} disabled={logs.loading} variant="secondary" size="sm">
					<IconRefresh className="mr-1.5 h-4 w-4" />
					{t("common.refresh")}
				</Button>
			</header>

			{logs.error && (
				<div
					role="alert"
					className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 p-3 text-sm text-destructive"
				>
					{t("admin.logs_load_failed")}
					<Button variant="secondary" size="sm" onClick={logs.refresh}>
						{t("admin.stats_retry")}
					</Button>
				</div>
			)}
			<AdminPagedList
				currentPage={logs.query.page}
				pageSize={logs.query.limit}
				total={logs.data?.total ?? 0}
				onPageChange={logs.goToPage}
				onPageSizeChange={logs.changeLimit}
				isLoading={logs.loading}
				header={
					<form
						key={JSON.stringify(filters)}
						className="contents"
						onSubmit={(event) => {
							event.preventDefault();
							const form = new FormData(event.currentTarget);
							const values = Object.fromEntries(
								[...form]
									.filter(([, value]) => String(value).trim())
									.map(([key, value]) => [key, String(value).trim()]),
							);
							if (values.start && values.end && values.start > values.end) {
								setRangeError(true);
								return;
							}
							setRangeError(false);
							if (!values.start && !values.end) {
								if (filters.from) values.from = filters.from;
								if (filters.to) values.to = filters.to;
							}
							if (filters.exclude_probes === "true") values.exclude_probes = "true";
							logs.apply(values);
						}}
					>
						<label className="min-w-0 basis-full @sm:max-w-sm @sm:flex-[1_1_10rem]">
							<span className="sr-only">{t("admin.search_logs_label")}</span>
							<div className="relative">
								<IconSearch className="pointer-events-none absolute left-3 top-2.5 h-4 w-4" />
								<input
									name="q"
									defaultValue={filters.q || ""}
									maxLength={2048}
									placeholder={t(
										kind !== "search"
											? "admin.filter_url_placeholder"
											: "admin.filter_query_placeholder",
									)}
									className={`${fieldClass} w-full pl-9`}
								/>
							</div>
						</label>
						{select(
							"outcome",
							t("admin.col_outcome"),
							TOOL_OUTCOMES.map((value) => ({ value, label: t(`admin.stats_${value}`) })),
						)}
						<Button
							type="button"
							size="sm"
							variant={filters.exclude_probes === "true" ? "primary" : "secondary"}
							aria-pressed={filters.exclude_probes === "true"}
							onClick={() => {
								const next: AdminLogFilters = { ...filters };
								if (next.exclude_probes === "true") delete next.exclude_probes;
								else next.exclude_probes = "true";
								logs.apply(next);
							}}
							title={t("admin.hide_probes_hint")}
							className="gap-1.5"
						>
							<IconFilter className="h-3.5 w-3.5" />
							{t("admin.hide_probes")}
						</Button>
						<Button type="submit" size="sm" disabled={logs.loading}>
							{t("admin.apply_filters")}
						</Button>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={(event) => {
								event.currentTarget.form?.reset();
								setRangeError(false);
								logs.apply({});
							}}
						>
							{t("admin.reset_filters")}
						</Button>
						<details
							className="min-w-0 open:order-last open:basis-full"
							open={moreOpen}
							onToggle={(event) => setMoreOpen(event.currentTarget.open)}
						>
							<summary className="w-fit cursor-pointer rounded py-2 text-xs text-subtle focus-visible:outline-2 focus-visible:outline-brand">
								<IconAdjustmentsHorizontal className="mr-1 inline h-3.5 w-3.5" />
								{t("admin.more_filters")}
							</summary>
							<div className="grid grid-cols-1 gap-3 py-2 sm:grid-cols-2 lg:grid-cols-4">
								{select(
									"channel",
									t("admin.col_channel"),
									["mcp", "cli", "unknown"].map((value) => ({
										value,
										label: t(`admin.channel_${value}`),
									})),
								)}
								<label className="space-y-1 text-xs text-subtle">
									<span className="block">{t("admin.col_reason")}</span>
									<input
										name="reason"
										defaultValue={filters.reason || ""}
										maxLength={100}
										placeholder={t(
											kind === "fetch"
												? "admin.reason_placeholder_fetch"
												: "admin.reason_placeholder_default",
										)}
										className={`${fieldClass} w-full`}
									/>
								</label>
								{kind === "fetch" && (
									<>
										{select(
											"source",
											t("admin.col_source"),
											["apple", "third_party"].map((value) => ({
												value,
												label: t(`admin.source_${value}`),
											})),
										)}
										{select(
											"provider",
											t("admin.col_provider"),
											["index", "apple_json", "apple_http", "firecrawl"].map((value) => ({
												value,
												label: t(`admin.provider_${value}`, { defaultValue: value }),
											})),
										)}
										{select(
											"cache",
											t("admin.col_cache"),
											["hit", "miss"].map((value) => ({ value, label: t(`admin.cache_${value}`) })),
										)}
									</>
								)}
								{(["start", "end"] as const).map((name) => (
									<label key={name} className="space-y-1 text-xs text-subtle">
										<span className="block">
											{t(name === "start" ? "admin.stats_start_date" : "admin.stats_end_date")} ·
											UTC+8
										</span>
										<input
											name={name}
											type="date"
											defaultValue={filters[name] || ""}
											className={`${fieldClass} w-full [color-scheme:light_dark]`}
										/>
									</label>
								))}
							</div>
						</details>
						{rangeError && (
							<p role="alert" className="order-last basis-full text-sm text-destructive">
								{t("admin.log_date_range_error")}
							</p>
						)}
					</form>
				}
			>
				{!logs.loading && !!logs.data?.logs.length && (
					<ul className="divide-y divide-border sm:hidden">
						{logs.data.logs.map((row) => (
							<li key={row.id}>
								<button
									type="button"
									className="block w-full min-w-0 space-y-2 p-4 text-left hover:bg-surface focus-visible:outline-2 focus-visible:outline-brand"
									aria-label={t("admin.open_log", {
										value: (row.requested_url || row.requested_query || row.id).slice(0, 120),
									})}
									onClick={(event) => {
										detailTrigger.current = event.currentTarget;
										setSelected(row);
									}}
								>
									<span className="flex items-center justify-between gap-2">
										<span className="font-mono text-[11px] text-subtle">
											{formatAdminDateTime(row.created_at)}
										</span>
										<span className="flex flex-wrap items-center gap-2">
											<Badge variant="outline">{t(`admin.channel_${row.channel}`)}</Badge>
											<LogOutcome outcome={row.outcome} />
										</span>
									</span>
									<span className="block truncate text-sm text-brand">
										{row.requested_url || row.requested_query || "—"}
									</span>
									<div className="text-xs text-subtle">
										<AdminUserLabel user={row.user} />
									</div>
									<span className="flex items-center justify-between gap-2 text-xs text-subtle">
										<span className="truncate">
											{kind === "fetch"
												? row.content_source
													? t(`admin.source_${row.content_source}`)
													: "—"
												: `${t("admin.col_results")}: ${row.result_count ?? 0}`}
										</span>
										<span>{formatAdminResponseTime(row.response_time_ms)}</span>
									</span>
								</button>
							</li>
						))}
					</ul>
				)}
				<div className={!logs.loading && logs.data?.logs.length ? "hidden sm:block" : ""}>
					<DataTable
						externalScroll
						columns={columns}
						data={logs.data?.logs ?? []}
						isLoading={logs.loading}
					/>
				</div>
			</AdminPagedList>
			<LogDetails
				log={selected}
				kind={kind}
				onClose={() => setSelected(null)}
				onReturnFocus={() => detailTrigger.current?.focus()}
			/>
		</div>
	);
}
