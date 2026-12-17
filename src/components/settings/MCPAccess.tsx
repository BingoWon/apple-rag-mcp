import { IconAppWindow, IconPlugConnected } from "@tabler/icons-react";
import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/Button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/Card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/Dialog";
import { api } from "@/lib/api";
import { formatDateOnly } from "@/lib/datetime";

interface MCPSession {
	id: string;
	client_id: string;
	client_name: string;
	scope: string;
	expires_at: number;
	created_at: number;
}

export function MCPAccess() {
	const { t, i18n } = useTranslation();
	const locale = i18n.resolvedLanguage ?? "en";
	const [rows, setRows] = useState<MCPSession[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState(false);
	const [busy, setBusy] = useState(false);
	const [target, setTarget] = useState<MCPSession | null>(null);

	const load = useCallback(async () => {
		setLoading(true);
		setError(false);
		try {
			const r = await api.get<MCPSession[]>("/mcp-oauth/sessions");
			if (!r.success || !r.data) throw Error();
			setRows(r.data);
		} catch {
			setError(true);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		load();
	}, [load]);

	const revoke = async () => {
		if (!target) return;
		setBusy(true);
		try {
			const r = await api.delete(`/mcp-oauth/sessions/${encodeURIComponent(target.id)}`);
			if (!r.success) throw new Error(r.error?.message || t("mcp_oauth.access_error"));
			setTarget(null);
			await load();
		} catch (err) {
			toast.error(err instanceof Error && err.message ? err.message : t("mcp_oauth.access_error"));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Card id="mcp-access" className="rounded-xl shadow-none">
			<CardHeader className="flex-row flex-wrap items-start justify-between gap-4 border-b border-border space-y-0">
				<div className="flex gap-3">
					<div className="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-surface">
						<IconPlugConnected size={20} className="text-brand" />
					</div>
					<div>
						<CardTitle className="text-base leading-6">{t("mcp_oauth.access_title")}</CardTitle>
						<CardDescription className="mt-1 max-w-md text-xs leading-relaxed">
							{t("mcp_oauth.access_description")}
						</CardDescription>
					</div>
				</div>
			</CardHeader>
			<CardContent className="p-0">
				<div className="border-b border-border bg-surface/50 px-6 py-4">
					<p className="text-xs leading-6 text-muted">{t("mcp_oauth.login_hint")}</p>
					<Link to="/connect" className="mt-2 inline-block text-sm text-brand hover:underline">
						{t("mcp_oauth.connect_guide")} →
					</Link>
				</div>
				{error ? (
					<div role="alert" className="flex items-center justify-between gap-3 px-6 py-5 text-sm">
						<p>{t("mcp_oauth.access_error")}</p>
						<Button variant="outline" size="sm" onClick={load}>
							{t("common.retry")}
						</Button>
					</div>
				) : loading ? (
					<div role="status" className="px-6 py-8 text-center text-sm text-subtle">
						{t("common.loading")}
					</div>
				) : rows.length === 0 ? (
					<div className="px-6 py-8 text-center">
						<IconAppWindow size={24} className="mx-auto mb-3 text-subtle" />
						<p className="text-sm font-medium">{t("mcp_oauth.no_sessions_title")}</p>
						<p className="mt-1 text-xs text-subtle">{t("mcp_oauth.no_sessions")}</p>
					</div>
				) : (
					<ul className="divide-y divide-border">
						{rows.map((row) => (
							<li key={row.id} className="flex items-center justify-between gap-3 px-6 py-4">
								<div className="flex min-w-0 items-center gap-3">
									<div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-subtle">
										<IconAppWindow size={18} />
									</div>
									<div className="min-w-0">
										<p className="truncate text-sm font-medium" title={row.client_name}>
											{row.client_name}
										</p>
										<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-subtle">
											<span>OAuth 2.1</span>
											<span aria-hidden="true">·</span>
											<span>
												{t("cli.expires", { date: formatDateOnly(row.expires_at, locale) })}
											</span>
										</div>
									</div>
								</div>
								<Button
									size="sm"
									variant="link"
									className="shrink-0 text-subtle hover:text-destructive"
									onClick={() => setTarget(row)}
									aria-label={t("cli.revoke_named", { name: row.client_name })}
								>
									{t("cli.revoke")}
								</Button>
							</li>
						))}
					</ul>
				)}
			</CardContent>
			<Dialog
				open={!!target}
				onOpenChange={(open) => {
					if (!open && !busy) setTarget(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t("cli.revoke")}</DialogTitle>
						<DialogDescription>
							{t("mcp_oauth.revoke_description", { name: target?.client_name })}
						</DialogDescription>
					</DialogHeader>
					<div className="flex justify-end gap-2">
						<Button variant="outline" disabled={busy} onClick={() => setTarget(null)}>
							{t("common.cancel")}
						</Button>
						<Button variant="destructive" loading={busy} disabled={busy} onClick={revoke}>
							{t("cli.revoke")}
						</Button>
					</div>
				</DialogContent>
			</Dialog>
		</Card>
	);
}
