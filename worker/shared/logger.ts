import { deleteEdgeKey, readEdgeJson, writeEdgeJsonNow } from "./edge-cache.js";
import { sendTelegram } from "./telegram.js";

let globalAlertUrl: string | undefined;
const ALERT_COOLDOWN_MS = 5 * 60 * 1000;
const ALERT_COOLDOWN_SECONDS = Math.ceil(ALERT_COOLDOWN_MS / 1000);
const ALERT_CACHE_NAMESPACE = "alert-dedup-v1";
const recentAlerts = new Map<string, number>();

function alertSignature(prefix: string, msg: string): string {
	const normalized = msg
		.slice(0, 160)
		.replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "<id>")
		.replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/gi, "<id>")
		.replace(/\d+/g, "<n>");
	return `${prefix}:${normalized}`;
}

export function setGlobalAlertUrl(url: string | undefined): void {
	globalAlertUrl = url;
}

export class Logger {
	private alertUrl?: string;
	private prefix: string;

	constructor(prefix: string) {
		this.prefix = prefix;
	}

	setAlertUrl(url: string | undefined): void {
		this.alertUrl = url;
	}

	info(msg: string): void {
		console.log(msg);
	}

	warn(msg: string): void {
		console.warn(msg);
	}

	async error(msg: string): Promise<void> {
		console.error(msg);
		const target = this.alertUrl ?? globalAlertUrl;
		if (!target) return;

		const now = Date.now();
		const key = `${target}:${alertSignature(this.prefix, msg)}`;
		if (now - (recentAlerts.get(key) ?? -Infinity) < ALERT_COOLDOWN_MS) {
			return;
		}
		for (const [oldKey, timestamp] of recentAlerts) {
			if (now - timestamp >= ALERT_COOLDOWN_MS) recentAlerts.delete(oldKey);
		}
		if (recentAlerts.size >= 128) recentAlerts.delete(recentAlerts.keys().next().value!);
		recentAlerts.set(key, now);

		// Cross-isolate POP-level cooldown via Edge Cache (independent of D1).
		const edgeHit = await readEdgeJson<{ at: number }>(ALERT_CACHE_NAMESPACE, key);
		if (edgeHit && now - edgeHit.at < ALERT_COOLDOWN_MS) {
			return;
		}
		await writeEdgeJsonNow(ALERT_CACHE_NAMESPACE, key, { at: now }, ALERT_COOLDOWN_SECONDS);

		const delivered = await sendTelegram(target, `${this.prefix} ${msg}`);
		if (!delivered) {
			if (recentAlerts.get(key) === now) recentAlerts.delete(key);
			await deleteEdgeKey(ALERT_CACHE_NAMESPACE, key);
		}
	}
}

export const logger = new Logger("[Apple RAG]");
