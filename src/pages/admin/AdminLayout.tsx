import { IconHome, IconLayoutDashboard, IconLogout } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { useTranslation } from "react-i18next";
import { Link, Outlet, useLocation } from "react-router-dom";
import { AdminAuth } from "@/components/admin/AdminAuth";
import { RouteErrorBoundary } from "@/components/ErrorBoundary";
import { Button } from "@/components/ui/Button";
import { LanguageSwitcher } from "@/components/ui/LanguageSwitcher";
import { LoaderFive } from "@/components/ui/loader";
import { ThemeToggle } from "@/components/ui/ThemeToggle";
import { api } from "@/lib/api";
import { TOOL_KINDS } from "../../../shared/tool-activity";

const adminNavItems = [
	{ href: "/admin", labelKey: "nav.overview", exact: true },
	{ href: "/admin/clients", labelKey: "client_stats.title", exact: false },
	{ href: "/admin/users", labelKey: "admin.users", exact: false },
	{ href: "/admin/mcp-tokens", labelKey: "nav.mcp_tokens", exact: false },
	{ href: "/admin/authorized-ips", labelKey: "nav.authorized_ips", exact: false },
	...TOOL_KINDS.map((tool) => ({
		href: `/admin/${tool}-logs`,
		labelKey: `admin.${tool}_logs`,
		exact: false,
	})),
	{ href: "/admin/user-subscriptions", labelKey: "admin.subscriptions", exact: false },
	{ href: "/admin/contact-messages", labelKey: "admin.contact_messages", exact: false },
];

export function AdminLayout() {
	const { t } = useTranslation();
	const { pathname } = useLocation();
	const [expiresAt, setExpiresAt] = useState<number | null>();
	const [signingOut, setSigningOut] = useState(false);
	const sync = useRef<BroadcastChannel | null>(null);
	const pending = useRef<AbortController | null>(null);

	useEffect(() => {
		const verify = () => {
			pending.current?.abort();
			pending.current = new AbortController();
			const { signal } = pending.current;
			api
				.adminSession(signal)
				.then(({ data }) => {
					if (!signal.aborted) setExpiresAt(data?.expires_at ?? null);
				})
				.catch(() => {
					if (!signal.aborted) setExpiresAt(null);
				});
		};
		const channel = new BroadcastChannel("admin-session");
		sync.current = channel;
		channel.onmessage = verify;
		window.addEventListener("admin-auth-expired", verify);
		window.addEventListener("pageshow", verify);
		verify();
		return () => {
			pending.current?.abort();
			sync.current = null;
			channel.close();
			window.removeEventListener("admin-auth-expired", verify);
			window.removeEventListener("pageshow", verify);
		};
	}, []);

	useEffect(() => {
		if (!expiresAt) return;
		const timer = window.setTimeout(
			() => setExpiresAt(null),
			Math.max(0, expiresAt * 1000 - Date.now()),
		);
		return () => window.clearTimeout(timer);
	}, [expiresAt]);

	function sessionChanged(expiry: number | null) {
		pending.current?.abort();
		setExpiresAt(expiry);
		sync.current?.postMessage("changed");
	}

	async function logout() {
		setSigningOut(true);
		try {
			await api.logoutAdmin();
			sessionChanged(null);
		} catch {
			toast.error(t("nav.logout_error"));
		} finally {
			setSigningOut(false);
		}
	}

	if (expiresAt === undefined) {
		return (
			<div className="min-h-dvh bg-background flex items-center justify-center">
				<LoaderFive text={t("admin.loading")} />
			</div>
		);
	}

	if (!expiresAt) {
		return <AdminAuth onAuthenticated={sessionChanged} />;
	}

	return (
		<div className="admin-layout min-h-dvh bg-background">
			<header className="bg-card shadow-sm border-b border-border">
				<div className="mx-auto flex min-h-12 flex-col-reverse gap-1 px-4 pt-2 sm:flex-row sm:items-center sm:gap-3 sm:px-6 sm:pt-0 lg:px-8">
					<nav
						aria-label={t("admin.title")}
						className="flex min-w-0 gap-4 overflow-x-auto sm:flex-1 sm:gap-6"
					>
						{adminNavItems.map((item) => {
							const normalizedPathname = pathname.replace(/\/$/, "") || "/";
							const normalizedHref = item.href.replace(/\/$/, "") || "/";
							const exactMatch = normalizedPathname === normalizedHref;
							const prefixMatchResult =
								normalizedPathname.startsWith(normalizedHref) && normalizedHref !== "/admin";
							const isActive = item.exact ? exactMatch : prefixMatchResult;

							return (
								<Link
									key={item.href}
									to={item.href}
									className={`shrink-0 whitespace-nowrap border-b-2 py-2.5 px-1 text-sm font-medium transition-colors ${
										isActive
											? "border-brand text-brand bg-brand/10"
											: "border-transparent text-subtle hover:text-foreground hover:border-border-strong"
									}`}
								>
									{t(item.labelKey)}
								</Link>
							);
						})}
					</nav>
					<div className="flex shrink-0 items-center justify-end gap-2">
						<LanguageSwitcher />
						<ThemeToggle />
						<Button asChild variant="outline" size="sm" className="h-8 gap-1.5 px-2.5 text-xs">
							<Link to="/">
								<IconHome aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
								<span className="sr-only md:not-sr-only">{t("admin.back_home")}</span>
							</Link>
						</Button>
						<Button asChild variant="outline" size="sm" className="h-8 gap-1.5 px-2.5 text-xs">
							<Link to="/overview">
								<IconLayoutDashboard aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
								<span className="sr-only md:not-sr-only">{t("admin.back_dashboard")}</span>
							</Link>
						</Button>
						<Button
							variant="outline"
							size="icon"
							className="h-8 w-8"
							aria-label={t("common.logout")}
							title={t("common.logout")}
							disabled={signingOut}
							onClick={logout}
						>
							<IconLogout aria-hidden="true" className="size-4" />
						</Button>
					</div>
				</div>
			</header>

			<main className="w-full min-w-0 mx-auto py-4 px-4 sm:px-6 sm:py-6 lg:px-8">
				<RouteErrorBoundary scope="page">
					<Outlet />
				</RouteErrorBoundary>
			</main>
		</div>
	);
}
