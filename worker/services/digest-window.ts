import type { DigestPeriodType } from "../../shared/doc-updates";

const DAY = 86_400_000;
export function formatUtcDayKey(date: Date) {
	return date.toISOString().slice(0, 10);
}
function monday(ms: number) {
	return ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY;
}
function firstMonday(year: number) {
	return monday(Date.UTC(year, 0, 4));
}
export function formatIsoWeekKey(date: Date) {
	const start = monday(Math.floor(date.getTime() / DAY) * DAY);
	const year = new Date(start + 3 * DAY).getUTCFullYear();
	const week = 1 + (start - firstMonday(year)) / (7 * DAY);
	return year + "-W" + String(week).padStart(2, "0");
}

export interface DigestWindow {
	periodType: DigestPeriodType;
	periodKey: string;
	windowStart: Date;
	windowEnd: Date;
}
export function closedWindow(
	periodType: DigestPeriodType,
	now: number,
	key?: string,
): DigestWindow {
	const today = Math.floor(now / DAY) * DAY;
	const weekly = periodType === "weekly";
	const span = weekly ? 7 * DAY : DAY;
	let start = (weekly ? monday(today) : today) - span;
	if (key !== undefined) {
		const match = /^(\d{4})-W(\d{2})$/.exec(key);
		start = weekly
			? match
				? firstMonday(Number(match[1])) + (Number(match[2]) - 1) * span
				: NaN
			: Date.parse(key + "T00:00:00Z");
	}
	if (!Number.isFinite(start) || start + span > today)
		throw new RangeError("A completed UTC period is required.");
	const windowStart = new Date(start);
	const periodKey = weekly ? formatIsoWeekKey(windowStart) : formatUtcDayKey(windowStart);
	if (key !== undefined && key !== periodKey) throw new RangeError("Invalid digest period.");
	return { periodType, periodKey, windowStart, windowEnd: new Date(start + span) };
}
