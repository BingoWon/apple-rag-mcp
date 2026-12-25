import type { PublicFunnelEvent } from "../../shared/funnel-events";

const ENDPOINT = "/api/events";

/**
 * Privacy-first, zero-cookie first-party funnel counter.
 * Uses sendBeacon when available and fails silently so UX is never affected.
 */
export function trackFunnelEvent(event: PublicFunnelEvent): void {
	if (typeof window === "undefined") return;
	const body = JSON.stringify({ event });
	try {
		if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
			const blob = new Blob([body], { type: "application/json" });
			if (navigator.sendBeacon(ENDPOINT, blob)) return;
		}
		void fetch(ENDPOINT, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body,
			keepalive: true,
			credentials: "omit",
		}).catch(() => {});
	} catch {
		// Telemetry must never surface errors to users.
	}
}
