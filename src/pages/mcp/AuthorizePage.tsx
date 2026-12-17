import {
	IconAppWindow,
	IconArrowRight,
	IconCheck,
	IconLock,
	IconMail,
	IconX,
} from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { AuthShell } from "@/components/auth/AuthShell";
import { Button } from "@/components/ui/Button";
import { useAuth } from "@/hooks/useAuth";
import { api } from "@/lib/api";
import { rememberAuthReturn } from "@/lib/auth-return";
import { useAuthStore } from "@/stores/auth";

interface MCPAuthorization {
	client_id: string;
	client_name: string;
	redirect_uri: string;
	scope: string;
	status: string;
	expires_at: string;
}

const SAFE_DESKTOP_SCHEMES = new Set([
	"cursor:",
	"vscode:",
	"vscode-insiders:",
	"windsurf:",
	"claude:",
	"zed:",
	"raycast:",
	"trae:",
	"kiro:",
	"antigravity:",
]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function isSafeClientRedirect(value: string): boolean {
	try {
		const url = new URL(value);
		if (url.username || url.password || url.hash) return false;
		if (url.protocol === "https:") return Boolean(url.hostname);
		if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
		return SAFE_DESKTOP_SCHEMES.has(url.protocol);
	} catch {
		return false;
	}
}

function redirectHostLabel(value: string): string {
	try {
		const url = new URL(value);
		if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
		return `${url.protocol}//${url.host || url.pathname}`;
	} catch {
		return value;
	}
}

export default function MCPAuthorizePage() {
	const { user } = useAuth();
	return <MCPAuthorizationForm key={user?.id ?? "anonymous"} />;
}

function MCPAuthorizationForm() {
	const { t } = useTranslation();
	const { isAuthenticated, isHydrated, user, token } = useAuth();
	const location = useLocation();
	const navigate = useNavigate();
	const [params] = useSearchParams();
	const request = params.get("request");
	const [data, setData] = useState<MCPAuthorization | null>(null);
	const [error, setError] = useState(false);
	const [busy, setBusy] = useState(false);
	const [done, setDone] = useState<boolean | null>(null);

	useEffect(() => {
		if (isHydrated && !isAuthenticated) {
			const path = location.pathname + location.search;
			rememberAuthReturn(path);
			navigate(`/login?return_to=${encodeURIComponent(path)}`, { replace: true });
		}
	}, [isHydrated, isAuthenticated, location.pathname, location.search, navigate]);

	useEffect(() => {
		if (!isAuthenticated) return;
		if (!request) {
			setError(true);
			return;
		}
		const controller = new AbortController();
		setError(false);
		setDone(null);
		setData(null);
		api
			.get<MCPAuthorization>("/mcp-oauth/authorization", {
				params: { request },
				signal: controller.signal,
			})
			.then((result) => {
				if (!result.success || !result.data) throw Error();
				setData(result.data);
			})
			.catch(() => {
				if (!controller.signal.aborted) setError(true);
			});
		return () => controller.abort();
	}, [isAuthenticated, request]);

	const decide = async (approve: boolean) => {
		if (!request || !token || useAuthStore.getState().token !== token) return;
		setBusy(true);
		try {
			const result = await api.post<{ approved: boolean; redirect_uri?: string }>(
				"/mcp-oauth/authorization",
				{ request, approve },
				{ headers: { Authorization: `Bearer ${token}` } },
			);
			if (useAuthStore.getState().token !== token) return;
			if (!result.success || !result.data) throw Error();
			const redirect = result.data.redirect_uri;
			if (redirect) {
				if (!isSafeClientRedirect(redirect)) throw Error();
				window.location.assign(redirect);
			}
			setDone(approve);
		} catch {
			setError(true);
		} finally {
			setBusy(false);
		}
	};

	return (
		<AuthShell>
			{done !== null || error || (data && data.status !== "pending") ? (
				<div className="auth-status" role={error ? "alert" : "status"}>
					<div
						className="auth-status-icon"
						data-tone={error ? "error" : done === true ? "success" : "neutral"}
					>
						{error || done === false || data?.status === "denied" ? (
							<IconX aria-hidden="true" />
						) : (
							<IconCheck aria-hidden="true" />
						)}
					</div>
					<h1 className="auth-title">
						{t(
							error
								? "mcp_oauth.error_title"
								: done === true
									? "mcp_oauth.success_title"
									: done === false
										? "mcp_oauth.denied_title"
										: "mcp_oauth.handled_title",
						)}
					</h1>
					<p className="auth-description">
						{t(
							error
								? "mcp_oauth.authorization_error"
								: done === true
									? "mcp_oauth.authorized"
									: done === false
										? "mcp_oauth.declined"
										: "mcp_oauth.already_handled",
						)}
					</p>
					<div className="auth-actions">
						<Button asChild variant="outline" className="auth-secondary">
							<Link to="/settings#mcp-access">
								{t("mcp_oauth.manage")}
								<IconArrowRight size={16} />
							</Link>
						</Button>
					</div>
				</div>
			) : data ? (
				<>
					<p className="auth-kicker">{t("mcp_oauth.login_label")}</p>
					<h1 className="auth-title">{t("mcp_oauth.authorize_title")}</h1>
					<p className="auth-description">
						{t("mcp_oauth.authorize_description", { client: data.client_name })}
					</p>
					<dl className="auth-identity">
						<div className="auth-identity-row">
							<IconMail className="auth-row-icon" aria-hidden="true" />
							<div>
								<dt>{t("mcp_oauth.account")}</dt>
								<dd>{user?.email}</dd>
							</div>
						</div>
						<div className="auth-identity-row">
							<IconAppWindow className="auth-row-icon" aria-hidden="true" />
							<div>
								<dt>{t("mcp_oauth.client")}</dt>
								<dd>{data.client_name}</dd>
								<p className="mt-0.5 text-[11px] text-subtle break-all">
									{redirectHostLabel(data.redirect_uri)}
								</p>
							</div>
						</div>
					</dl>
					<ul className="auth-permissions">
						<li>
							<IconCheck className="auth-check" aria-hidden="true" />
							{t("cli.search_permission")}
						</li>
						<li>
							<IconCheck className="auth-check" aria-hidden="true" />
							{t("cli.browse_permission")}
						</li>
						<li>
							<IconCheck className="auth-check" aria-hidden="true" />
							{t("cli.read_permission")}
						</li>
					</ul>
					<p className="auth-note">{t("cli.quota_note")}</p>
					<div className="auth-actions">
						<Button
							variant="outline"
							className="auth-secondary"
							disabled={busy}
							onClick={() => decide(false)}
						>
							{t("mcp_oauth.deny")}
						</Button>
						<Button
							variant="primary"
							className="auth-primary"
							loading={busy}
							disabled={busy}
							onClick={() => decide(true)}
						>
							{t("mcp_oauth.allow")}
							<IconArrowRight size={16} aria-hidden="true" />
						</Button>
					</div>
					<p className="auth-safety">
						<IconLock aria-hidden="true" />
						{t("mcp_oauth.consent_check")}
					</p>
				</>
			) : (
				<div className="auth-loading" role="status">
					<span className="auth-spinner" aria-hidden="true" />
					{t("common.loading")}
				</div>
			)}
		</AuthShell>
	);
}
