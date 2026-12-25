import { IconCheck, IconCreditCard } from "@tabler/icons-react";
import Alipay from "@thesvg/react/alipay";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router-dom";
import { EvervaultCard, Icon } from "@/components/effects/evervault-card";
import { Button } from "@/components/ui/Button";
import { useAuth } from "@/hooks/useAuth";
import { getPricingTiers } from "@/lib/plans";
import { trackFunnelEvent } from "@/lib/telemetry";
import { useDashboardStore } from "@/stores/dashboard";
import { activateFabContact } from "@/utils/contact";
import { PricingModal } from "./PricingModal";

export function PricingSection({ embedded = false }: { embedded?: boolean }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { isAuthenticated } = useAuth();
	const subscription = useDashboardStore((s) => s.subscription);
	const fetchSubscription = useDashboardStore((s) => s.fetchSubscription);
	const tiers = getPricingTiers();
	const sectionRef = useRef<HTMLDivElement>(null);

	const hasActivePaidPlan =
		isAuthenticated &&
		subscription &&
		subscription.plan_id !== "hobby" &&
		subscription.status === "active";

	useEffect(() => {
		if (isAuthenticated && !subscription) {
			fetchSubscription();
		}
	}, [isAuthenticated, subscription, fetchSubscription]);

	useEffect(() => {
		const el = sectionRef.current;
		if (!el || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) {
					trackFunnelEvent("pricing_view");
					observer.disconnect();
				}
			},
			{ threshold: 0.25 },
		);
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	return (
		<div
			ref={sectionRef}
			className={
				embedded
					? "rounded-xl border border-border bg-surface p-6 sm:p-8"
					: "home-section home-content rounded-xl bg-surface"
			}
			id={embedded ? undefined : "pricing"}
		>
			<div className={embedded ? "mb-8 text-center" : "home-section-heading text-center"}>
				<h2 className="text-base font-semibold leading-7 text-brand">{t("pricing.eyebrow")}</h2>
				<p className="mt-2 text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
					{t("pricing.title")}
				</p>
				<p className="mt-4 sm:mt-6 text-lg leading-8 text-muted">{t("pricing.subtitle")}</p>
			</div>
			<div className="mx-auto grid max-w-md grid-cols-1 gap-y-6 lg:mx-0 lg:max-w-none lg:grid-cols-3 lg:gap-x-8 lg:gap-y-0 lg:items-start">
				{tiers.map((tier) => (
					<div key={tier.id} className="border border-border flex flex-col w-full relative">
						{/* Corner Icons */}
						<Icon aria-hidden="true" className="absolute h-6 w-6 -top-3 -left-3 text-foreground" />
						<Icon
							aria-hidden="true"
							className="absolute h-6 w-6 -bottom-3 -left-3 text-foreground"
						/>
						<Icon aria-hidden="true" className="absolute h-6 w-6 -top-3 -right-3 text-foreground" />
						<Icon
							aria-hidden="true"
							className="absolute h-6 w-6 -bottom-3 -right-3 text-foreground"
						/>
						<EvervaultCard
							className="w-full h-full"
							gradientFrom={tier.gradientFrom}
							gradientTo={tier.gradientTo}
						>
							<div className="flex flex-col justify-between h-full">
								<div>
									<div className="flex items-center justify-between gap-x-4">
										<h3
											id={tier.id}
											className={`text-lg font-semibold leading-8 ${
												tier.popular ? "text-brand" : "text-foreground"
											}`}
										>
											{tier.name}
										</h3>
										{tier.popular ? (
											<div className="flex items-center gap-1.5">
												<span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold text-white bg-[#635BFF]">
													<IconCreditCard className="w-3 h-3" />
													{t("pricing.badge_card")}
												</span>
												<span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold text-white bg-[#1677FF]">
													<Alipay aria-hidden="true" variant="mono" className="w-3 h-3" />
													{t("pricing.badge_alipay")}
												</span>
											</div>
										) : null}
									</div>
									<p className="mt-3 sm:mt-4 text-sm leading-6 text-muted">{tier.description}</p>
									<p className="mt-4 sm:mt-6 flex items-baseline gap-x-1">
										<span
											className={
												tier.popular
													? "text-4xl font-bold text-brand"
													: "text-4xl font-bold text-foreground"
											}
										>
											{tier.displayPrice}
										</span>
									</p>
									<ul className="mt-6 sm:mt-8 space-y-2 sm:space-y-3 text-sm leading-6 text-muted">
										{tier.features.map((feature) => (
											<li key={feature} className="flex gap-x-3">
												<IconCheck className="h-6 w-5 flex-none text-brand" aria-hidden="true" />
												<span className="min-w-0">{feature}</span>
											</li>
										))}
									</ul>
								</div>
								{tier.action === "contact" ? (
									<Button
										variant={tier.popular ? "primary" : "outline"}
										className="mt-6 sm:mt-8 w-full"
										onClick={activateFabContact}
									>
										{t("common.contact_us")}
									</Button>
								) : tier.action === "register" ? (
									isAuthenticated ? (
										<Button variant="outline" disabled className="mt-6 sm:mt-8 w-full">
											{subscription?.plan_id === "hobby"
												? t("billing.current_plan")
												: t("plans.hobby")}
										</Button>
									) : (
										<Button
											asChild
											variant={tier.popular ? "primary" : "outline"}
											className="mt-6 sm:mt-8 w-full"
										>
											<Link to={tier.href}>{t("common.get_started")}</Link>
										</Button>
									)
								) : hasActivePaidPlan ? (
									<Button
										variant={tier.popular ? "primary" : "outline"}
										className="mt-6 sm:mt-8 w-full"
										onClick={() => navigate("/billing/")}
									>
										{subscription?.payment_type === "one_time"
											? t("pricing.view_plan")
											: t("pricing.manage_subscription")}
									</Button>
								) : (
									<PricingModal>
										<Button
											variant="primary"
											className="mt-6 w-full sm:mt-8"
											onClick={() => trackFunnelEvent("upgrade_click")}
										>
											{t("common.get_started")}
										</Button>
									</PricingModal>
								)}
							</div>
						</EvervaultCard>
					</div>
				))}
			</div>
			<p className="mt-6 text-center text-sm text-muted">{t("pricing.shared_quota")}</p>
		</div>
	);
}
