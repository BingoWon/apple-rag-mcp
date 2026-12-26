import { z } from "zod";

const time = z.iso.datetime({ offset: true });
const instant = time.nullable();
export const collectionHealth = z.object({
	checked_at: time,
	radar_at: instant,
	sweep_at: instant,
	catalog_at: instant,
	backup_at: instant,
	radar_runs: z.number(),
	sweep_runs: z.number(),
	failed_pages: z.number(),
	overdue: z.number(),
	missing_ticks: z.number(),
});
export type CollectionHealth = z.infer<typeof collectionHealth>;
export const billingDestination = z.enum([
	"enabled",
	"endpoint_disabled",
	"event_missing",
	"missing",
	"unverified",
]);
export type BillingDestination = z.infer<typeof billingDestination>;

export function collectionIssues(data: CollectionHealth | null, now: number) {
	const issues: string[] = [];
	const late = (time: string | null, minutes: number) =>
		!time || !Number.isFinite(Date.parse(time)) || now - Date.parse(time) > minutes * 60_000;
	if (!data || late(data.checked_at, 11)) issues.push("monitor");
	if (!data) return issues;
	if (data.missing_ticks >= 2) issues.push("collector");
	if (late(data.catalog_at, 390)) issues.push("catalog");
	if (late(data.backup_at, 36 * 60)) issues.push("backup");
	return issues;
}
