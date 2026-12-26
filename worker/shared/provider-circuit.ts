import type { WaitUntilContext } from "../services/d1-utils.js";
import {
	type DecisionResponse,
	decisionScores,
	EMBEDDING_DIMENSIONS,
	JEV_MODEL,
	MICROSOFT_DECISION_MODEL,
	singleVector,
	validateScores,
	ZENMUX_JEV_MODEL,
} from "../services/model-contracts";
import { DEEPINFRA_CONFIG } from "../services/model-request.js";
import { readEdgeJson, writeEdgeJson } from "./edge-cache.js";
import { formatOutageDuration } from "./ops-alert-state.js";
import { sendTelegram } from "./telegram.js";
import type { Env } from "./types.js";

export type CircuitProviderId =
	| "embedding:DeepInfra"
	| "embedding:SiliconFlow"
	| "rerank:typesafe"
	| "rerank:zenmux"
	| "rerank:microsoft"
	| "rerank:deepinfra"
	| "fetch:firecrawl";

export interface OpenCircuit {
	readonly provider: CircuitProviderId;
	readonly httpStatus: number;
	readonly detail: string;
	readonly keyFp: string;
	readonly openedAt: number;
	readonly lastAlertAt: number;
	readonly failureCount: number;
	readonly lastProbeAt: number;
	readonly probeCount: number;
}

export interface CircuitProbeResult {
	readonly provider: CircuitProviderId;
	readonly action: "recovered" | "still_open" | "skipped" | "cleared_unconfigured";
	readonly httpStatus?: number;
	readonly detail?: string;
}

interface CircuitPayload {
	httpStatus: number;
	detail: string;
	keyFp: string;
	lastProbeAt: number;
	probeCount: number;
}

interface AlertStateRow {
	key: string;
	first_failed_at: number;
	last_alert_at: number;
	failure_count: number;
	last_error: string | null;
}

interface SerializedSnapshot {
	savedAt: number;
	entries: OpenCircuit[];
}

const CIRCUIT_KEY_PREFIX = "circuit:";
const CIRCUIT_KEY_UPPER = "circuit;";
const CACHE_NAMESPACE = "circuit-v1";
const CACHE_KEY = "snapshot";
const SNAPSHOT_TTL_MS = 60_000;
const SNAPSHOT_TTL_SECONDS = 60;
const D1_READ_TIMEOUT_MS = 250;
const LOCAL_TRIP_HOLD_MS = 90_000;
const MEMORY_ONLY_CIRCUIT_MS = 30 * 60_000;
const ALERT_REMINDER_MS = 6 * 60 * 60_000;
const PROBE_TIMEOUT_MS = 5_000;
const encoder = new TextEncoder();

const KNOWN_PROVIDERS = new Set<string>([
	"embedding:DeepInfra",
	"embedding:SiliconFlow",
	"rerank:typesafe",
	"rerank:zenmux",
	"rerank:microsoft",
	"rerank:deepinfra",
	"fetch:firecrawl",
]);

let snapshot: Map<CircuitProviderId, OpenCircuit> | null = null;
let snapshotLoadedAt = 0;
let inflightLoad: Promise<Map<CircuitProviderId, OpenCircuit>> | null = null;
const localTrips = new Map<CircuitProviderId, { entry: OpenCircuit; expiresAt: number }>();
const fingerprintCache = new Map<string, string>();

export function isFatalProviderStatus(status?: number | null): status is 401 | 402 | 403 {
	return status === 401 || status === 402 || status === 403;
}

export function resetProviderCircuitCache(): void {
	snapshot = null;
	snapshotLoadedAt = 0;
	inflightLoad = null;
	localTrips.clear();
}

export async function keyFingerprint(apiKey?: string): Promise<string> {
	if (!apiKey) return "";
	const cached = fingerprintCache.get(apiKey);
	if (cached) return cached;
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(apiKey));
	const hex = Array.from(new Uint8Array(digest).subarray(0, 6), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
	if (fingerprintCache.size >= 32) fingerprintCache.clear();
	fingerprintCache.set(apiKey, hex);
	return hex;
}

function circuitKey(provider: CircuitProviderId): string {
	return `${CIRCUIT_KEY_PREFIX}${provider}`;
}

function parseProvider(key: string): CircuitProviderId | null {
	if (!key.startsWith(CIRCUIT_KEY_PREFIX)) return null;
	const id = key.slice(CIRCUIT_KEY_PREFIX.length);
	return KNOWN_PROVIDERS.has(id) ? (id as CircuitProviderId) : null;
}

function sanitizeDetail(detail: string | undefined, apiKey?: string): string {
	let clean = (detail ?? "").replace(/\s+/g, " ").trim();
	if (apiKey) clean = clean.replaceAll(apiKey, "[REDACTED]");
	return clean.slice(0, 200);
}

function parsePayload(raw: string | null): CircuitPayload {
	if (raw) {
		try {
			const parsed = JSON.parse(raw) as Partial<CircuitPayload>;
			if (typeof parsed === "object" && parsed !== null) {
				return {
					httpStatus: typeof parsed.httpStatus === "number" ? parsed.httpStatus : 402,
					detail: typeof parsed.detail === "string" ? parsed.detail : "",
					keyFp: typeof parsed.keyFp === "string" ? parsed.keyFp : "",
					lastProbeAt: typeof parsed.lastProbeAt === "number" ? parsed.lastProbeAt : 0,
					probeCount: typeof parsed.probeCount === "number" ? parsed.probeCount : 0,
				};
			}
		} catch {
			return {
				httpStatus: 402,
				detail: raw.slice(0, 200),
				keyFp: "",
				lastProbeAt: 0,
				probeCount: 0,
			};
		}
	}
	return { httpStatus: 402, detail: "", keyFp: "", lastProbeAt: 0, probeCount: 0 };
}

function rowToCircuit(row: AlertStateRow): OpenCircuit | null {
	const provider = parseProvider(row.key);
	if (!provider) return null;
	const payload = parsePayload(row.last_error);
	return {
		provider,
		httpStatus: payload.httpStatus,
		detail: payload.detail,
		keyFp: payload.keyFp,
		openedAt: row.first_failed_at,
		lastAlertAt: row.last_alert_at,
		failureCount: row.failure_count,
		lastProbeAt: payload.lastProbeAt,
		probeCount: payload.probeCount,
	};
}

function mergeLocalTrips(
	base: Map<CircuitProviderId, OpenCircuit>,
	now: number,
): Map<CircuitProviderId, OpenCircuit> {
	const merged = new Map(base);
	for (const [provider, local] of localTrips) {
		if (now >= local.expiresAt) {
			localTrips.delete(provider);
			continue;
		}
		if (!merged.has(provider)) merged.set(provider, local.entry);
	}
	return merged;
}

async function queryOpenCircuitsFromD1(
	db: D1Database,
): Promise<Map<CircuitProviderId, OpenCircuit>> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const queryPromise = db
		.prepare(
			`SELECT key, first_failed_at, last_alert_at, failure_count, last_error
			 FROM ops_alert_state
			 WHERE key >= ? AND key < ? AND status = 'open'`,
		)
		.bind(CIRCUIT_KEY_PREFIX, CIRCUIT_KEY_UPPER)
		.all<AlertStateRow>();
	const timeoutPromise = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("circuit D1 read timed out")), D1_READ_TIMEOUT_MS);
	});
	try {
		const res = await Promise.race([queryPromise, timeoutPromise]);
		const map = new Map<CircuitProviderId, OpenCircuit>();
		for (const row of res.results ?? []) {
			const parsed = rowToCircuit(row);
			if (parsed) map.set(parsed.provider, parsed);
		}
		return map;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function persistEdgeSnapshot(
	entries: Map<CircuitProviderId, OpenCircuit>,
	ctx?: WaitUntilContext,
	now = Date.now(),
): void {
	const serialized: SerializedSnapshot = {
		savedAt: now,
		entries: Array.from(entries.values()),
	};
	writeEdgeJson(CACHE_NAMESPACE, CACHE_KEY, serialized, SNAPSHOT_TTL_SECONDS, ctx);
}

/**
 * Load globally open circuits with 3-tier caching:
 * - L1 in-isolate memory (0 ms, 60s TTL)
 * - L2 POP Edge Cache (< 1 ms, 60s TTL)
 * - L3 D1 ops_alert_state (global, 250 ms fail-open timeout)
 */
export async function loadOpenCircuits(
	db: D1Database | undefined,
	ctx?: WaitUntilContext,
	now = Date.now(),
): Promise<Map<CircuitProviderId, OpenCircuit>> {
	if (!db) {
		return mergeLocalTrips(new Map(), now);
	}
	if (snapshot && now - snapshotLoadedAt < SNAPSHOT_TTL_MS) {
		return mergeLocalTrips(snapshot, now);
	}
	if (inflightLoad) return inflightLoad;

	inflightLoad = (async () => {
		try {
			const edge = await readEdgeJson<SerializedSnapshot>(CACHE_NAMESPACE, CACHE_KEY);
			if (edge && Array.isArray(edge.entries) && now - edge.savedAt < SNAPSHOT_TTL_MS) {
				const fromEdge = new Map<CircuitProviderId, OpenCircuit>();
				for (const entry of edge.entries) {
					if (KNOWN_PROVIDERS.has(entry.provider)) fromEdge.set(entry.provider, entry);
				}
				snapshot = fromEdge;
				snapshotLoadedAt = now;
				return mergeLocalTrips(fromEdge, now);
			}
			const fromD1 = await queryOpenCircuitsFromD1(db);
			snapshot = fromD1;
			snapshotLoadedAt = now;
			persistEdgeSnapshot(fromD1, ctx, now);
			return mergeLocalTrips(fromD1, now);
		} catch (error) {
			console.warn(
				`[PROVIDER_CIRCUIT] Failed to load open circuits: ${error instanceof Error ? error.message : String(error)}`,
			);
			return mergeLocalTrips(snapshot ?? new Map(), now);
		} finally {
			inflightLoad = null;
		}
	})();

	return inflightLoad;
}

/**
 * Check whether a provider circuit is currently open for the configured API key.
 * If the API key fingerprint changed (secret rotation), auto-closes the circuit immediately.
 */
export async function isProviderCircuitOpen(
	circuits: Map<CircuitProviderId, OpenCircuit>,
	provider: CircuitProviderId,
	apiKey: string | undefined,
	db: D1Database | undefined,
	ctx?: WaitUntilContext,
): Promise<boolean> {
	const entry = circuits.get(provider);
	if (!entry) return false;
	const currentFp = await keyFingerprint(apiKey);
	if (entry.keyFp && currentFp && entry.keyFp !== currentFp) {
		circuits.delete(provider);
		void clearProviderCircuit(db, provider, ctx);
		return false;
	}
	return true;
}

export interface TripCircuitInput {
	readonly provider: CircuitProviderId;
	readonly httpStatus: 401 | 402 | 403;
	readonly detail?: string;
	readonly apiKey?: string;
	readonly alertUrl?: string;
	readonly now?: number;
}

/**
 * Trip a provider circuit immediately in L1/L2/D1 and send one deduplicated Telegram ops alert.
 * Subsequent user traffic across all Cloudflare POPs and cold isolates skips the dead provider
 * until background cron probes confirm recovery or the API key is rotated.
 */
export async function tripProviderCircuit(
	db: D1Database | undefined,
	ctx: WaitUntilContext | undefined,
	input: TripCircuitInput,
): Promise<void> {
	const now = input.now ?? Date.now();
	const fp = await keyFingerprint(input.apiKey);
	const detail = sanitizeDetail(input.detail, input.apiKey);
	const entry: OpenCircuit = {
		provider: input.provider,
		httpStatus: input.httpStatus,
		detail,
		keyFp: fp,
		openedAt: now,
		lastAlertAt: now,
		failureCount: 1,
		lastProbeAt: 0,
		probeCount: 0,
	};

	localTrips.set(input.provider, {
		entry,
		expiresAt: now + (db ? LOCAL_TRIP_HOLD_MS : MEMORY_ONLY_CIRCUIT_MS),
	});
	if (snapshot) snapshot.set(input.provider, entry);

	if (!db) return;

	const work = (async () => {
		const key = circuitKey(input.provider);
		const payload: CircuitPayload = {
			httpStatus: input.httpStatus,
			detail,
			keyFp: fp,
			lastProbeAt: 0,
			probeCount: 0,
		};
		let shouldAlert = false;
		let alertKind: "opened" | "reminder" = "opened";
		let durationMs = 0;

		try {
			const existing = await db
				.prepare(
					"SELECT key, first_failed_at, last_alert_at, failure_count, last_error FROM ops_alert_state WHERE key = ?",
				)
				.bind(key)
				.first<AlertStateRow>();

			if (!existing) {
				await db
					.prepare(
						`INSERT INTO ops_alert_state (key, status, first_failed_at, last_alert_at, failure_count, last_error)
						 VALUES (?, 'open', ?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET
						   status = 'open',
						   failure_count = ops_alert_state.failure_count + 1,
						   last_error = excluded.last_error`,
					)
					.bind(key, now, now, JSON.stringify(payload))
					.run();
				shouldAlert = true;
				alertKind = "opened";
			} else {
				const prev = parsePayload(existing.last_error);
				const updatedPayload: CircuitPayload = {
					...prev,
					httpStatus: input.httpStatus,
					detail: detail || prev.detail,
					keyFp: fp || prev.keyFp,
				};
				durationMs = Math.max(0, now - existing.first_failed_at);
				const shouldRemind = now - existing.last_alert_at >= ALERT_REMINDER_MS;
				const nextAlertAt = shouldRemind ? now : existing.last_alert_at;
				await db
					.prepare(
						`UPDATE ops_alert_state
						 SET status = 'open', failure_count = failure_count + 1, last_alert_at = ?, last_error = ?
						 WHERE key = ?`,
					)
					.bind(nextAlertAt, JSON.stringify(updatedPayload), key)
					.run();
				shouldAlert = shouldRemind;
				alertKind = "reminder";
			}

			const refreshed = await queryOpenCircuitsFromD1(db).catch(() =>
				mergeLocalTrips(snapshot ?? new Map(), now),
			);
			snapshot = refreshed;
			snapshotLoadedAt = now;
			persistEdgeSnapshot(refreshed, undefined, now);
		} catch (error) {
			console.warn(
				`[PROVIDER_CIRCUIT] Failed to persist trip for ${input.provider}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}

		if (shouldAlert && input.alertUrl) {
			const reasonText = detail ? ` (${detail})` : "";
			const message =
				alertKind === "opened"
					? `[CIRCUIT OPEN] ${input.provider} disabled globally after HTTP ${input.httpStatus}${reasonText}. User traffic now bypasses this provider automatically; background cron will probe for recovery (rotating the API key re-enables it immediately).`
					: `[CIRCUIT STILL OPEN] ${input.provider} remains disabled after ${formatOutageDuration(durationMs)} (HTTP ${input.httpStatus}${reasonText}).`;
			await sendTelegram(input.alertUrl, message).catch(() => {});
		}
	})();

	if (ctx) ctx.waitUntil(work);
	else await work;
}

export async function clearProviderCircuit(
	db: D1Database | undefined,
	provider: CircuitProviderId,
	ctx?: WaitUntilContext,
): Promise<void> {
	localTrips.delete(provider);
	snapshot?.delete(provider);
	const now = Date.now();
	if (snapshot) persistEdgeSnapshot(snapshot, ctx, now);
	if (!db) return;

	const work = (async () => {
		try {
			await db
				.prepare("DELETE FROM ops_alert_state WHERE key = ?")
				.bind(circuitKey(provider))
				.run();
			const refreshed = await queryOpenCircuitsFromD1(db).catch(() => new Map());
			snapshot = refreshed;
			snapshotLoadedAt = Date.now();
			persistEdgeSnapshot(refreshed, undefined, snapshotLoadedAt);
		} catch (error) {
			console.warn(
				`[PROVIDER_CIRCUIT] Failed to clear circuit ${provider}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	})();

	if (ctx) ctx.waitUntil(work);
	else await work;
}

export async function listOpenProviderCircuits(db: D1Database): Promise<OpenCircuit[]> {
	const map = await queryOpenCircuitsFromD1(db);
	return Array.from(map.values()).sort((a, b) => a.openedAt - b.openedAt);
}

function probeIntervalMs(probeCount: number): number {
	if (probeCount < 4) return 15 * 60_000;
	if (probeCount < 12) return 30 * 60_000;
	return 60 * 60_000;
}

function providerApiKey(env: Partial<Env>, provider: CircuitProviderId): string | undefined {
	switch (provider) {
		case "embedding:DeepInfra":
		case "rerank:deepinfra":
			return env.DEEPINFRA_API_KEY;
		case "embedding:SiliconFlow":
			return env.SILICONFLOW_API_KEY;
		case "rerank:typesafe":
			return env.TYPESAFE_API_KEY;
		case "rerank:zenmux":
		case "rerank:microsoft":
			return env.ZENMUX_API_KEY;
		case "fetch:firecrawl":
			return env.FIRECRAWL_API_KEY;
	}
}

async function runSingleProviderProbe(
	provider: CircuitProviderId,
	apiKey: string,
): Promise<{ status: "ok" | "fatal" | "inconclusive"; httpStatus?: number; detail?: string }> {
	const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
	const jsonHeaders = {
		Authorization: `Bearer ${apiKey}`,
		"Content-Type": "application/json",
		"User-Agent": DEEPINFRA_CONFIG.USER_AGENT,
	};
	try {
		let res: Response;
		const model =
			provider === "rerank:typesafe"
				? JEV_MODEL
				: provider === "rerank:microsoft"
					? MICROSOFT_DECISION_MODEL
					: ZENMUX_JEV_MODEL;
		switch (provider) {
			case "embedding:DeepInfra":
				res = await fetch(`${DEEPINFRA_CONFIG.BASE_URL}/v1/openai/embeddings`, {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({
						model: DEEPINFRA_CONFIG.EMBEDDING_MODEL,
						input: "ok",
						encoding_format: "base64",
					}),
					signal,
				});
				break;
			case "embedding:SiliconFlow":
				res = await fetch("https://api.siliconflow.cn/v1/embeddings", {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({
						model: DEEPINFRA_CONFIG.EMBEDDING_MODEL,
						input: "ok",
						encoding_format: "base64",
						dimensions: EMBEDDING_DIMENSIONS,
					}),
					signal,
				});
				break;
			case "rerank:typesafe":
			case "rerank:microsoft":
			case "rerank:zenmux":
				res = await fetch(
					provider === "rerank:typesafe"
						? "https://api.typesafe.ai/v1/systemone"
						: "https://zenmux.ai/api/v1/systemone",
					{
						method: "POST",
						headers: jsonHeaders,
						body: JSON.stringify({
							model,
							state: {
								query: "ok",
								documents: [{ id: "d0", title: "ok", url: "https://apple.com", content: "ok" }],
							},
							questions: {
								d0: {
									type: "score",
									instructions: "Score relevance.",
									criteria: ["0", "1", "2", "3"],
								},
							},
						}),
						signal,
					},
				);
				break;
			case "rerank:deepinfra":
				res = await fetch(
					`${DEEPINFRA_CONFIG.BASE_URL}/v1/inference/${DEEPINFRA_CONFIG.RERANKER_MODEL}`,
					{
						method: "POST",
						headers: jsonHeaders,
						body: JSON.stringify({ queries: ["ok"], documents: ["ok"], top_n: 1 }),
						signal,
					},
				);
				break;
			case "fetch:firecrawl": {
				res = await fetch("https://api.firecrawl.dev/v2/team/credit-usage", {
					method: "GET",
					headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": DEEPINFRA_CONFIG.USER_AGENT },
					signal,
				});
				if (res.ok) {
					const data = (await res.json().catch(() => null)) as {
						data?: { remainingCredits?: number };
					} | null;
					const remaining = data?.data?.remainingCredits;
					if (typeof remaining !== "number" || !Number.isFinite(remaining))
						return {
							status: "inconclusive",
							httpStatus: res.status,
							detail: "Missing credit balance",
						};
					if (remaining <= 0) {
						return { status: "fatal", httpStatus: 402, detail: "remainingCredits=0" };
					}
					return { status: "ok", httpStatus: res.status };
				}
				break;
			}
		}

		if (res.ok) {
			try {
				if (provider.startsWith("embedding:")) singleVector(await res.json());
				else if (provider === "rerank:deepinfra")
					validateScores((await res.json<{ scores?: unknown }>())?.scores, 1);
				else decisionScores(await res.json<DecisionResponse>(), model, ["d0"]);
			} catch {
				return { status: "inconclusive", httpStatus: res.status, detail: "Invalid model response" };
			}
			return { status: "ok", httpStatus: res.status };
		}
		const body = await res.text().catch(() => "");
		const detail = sanitizeDetail(body, apiKey);
		if (isFatalProviderStatus(res.status)) {
			return { status: "fatal", httpStatus: res.status, detail };
		}
		return { status: "inconclusive", httpStatus: res.status, detail };
	} catch (error) {
		return {
			status: "inconclusive",
			detail: sanitizeDetail(error instanceof Error ? error.message : String(error), apiKey),
		};
	}
}

/**
 * Background self-healing probe executed by the scheduled cron (zero user request impact).
 * Does nothing (1 fast D1 range read, 0 external calls) when no provider circuits are open.
 */
export async function probeOpenProviderCircuits(
	env: Partial<Env>,
	options: { now?: number; force?: boolean; provider?: CircuitProviderId } = {},
): Promise<CircuitProbeResult[]> {
	if (!env.DB) return [];
	const now = options.now ?? Date.now();
	const openMap = await queryOpenCircuitsFromD1(env.DB);
	if (openMap.size === 0) return [];

	const results: CircuitProbeResult[] = [];
	let changed = false;

	for (const entry of openMap.values()) {
		if (options.provider && entry.provider !== options.provider) continue;
		const apiKey = providerApiKey(env, entry.provider);
		if (!apiKey) {
			await env.DB.prepare("DELETE FROM ops_alert_state WHERE key = ?")
				.bind(circuitKey(entry.provider))
				.run();
			localTrips.delete(entry.provider);
			openMap.delete(entry.provider);
			changed = true;
			results.push({ provider: entry.provider, action: "cleared_unconfigured" });
			continue;
		}

		const currentFp = await keyFingerprint(apiKey);
		const keyRotated = Boolean(entry.keyFp && currentFp && entry.keyFp !== currentFp);
		const lastCheck = entry.lastProbeAt > 0 ? entry.lastProbeAt : entry.openedAt;
		const due = options.force || keyRotated || now - lastCheck >= probeIntervalMs(entry.probeCount);
		if (!due) {
			results.push({ provider: entry.provider, action: "skipped" });
			continue;
		}

		const probe = await runSingleProviderProbe(entry.provider, apiKey);
		if (probe.status === "ok") {
			await env.DB.prepare("DELETE FROM ops_alert_state WHERE key = ?")
				.bind(circuitKey(entry.provider))
				.run();
			localTrips.delete(entry.provider);
			openMap.delete(entry.provider);
			changed = true;
			if (env.TELEGRAM_ALERT_BOT_URL) {
				const duration = formatOutageDuration(Math.max(1000, now - entry.openedAt));
				await sendTelegram(
					env.TELEGRAM_ALERT_BOT_URL,
					`[CIRCUIT RECOVERED] ${entry.provider} is healthy again after ${duration} and has been re-enabled automatically.`,
				).catch(() => {});
			}
			results.push({ provider: entry.provider, action: "recovered", httpStatus: probe.httpStatus });
			continue;
		}

		const nextPayload: CircuitPayload = {
			httpStatus:
				probe.status === "fatal" && probe.httpStatus ? probe.httpStatus : entry.httpStatus,
			detail: probe.detail || entry.detail,
			keyFp: currentFp || entry.keyFp,
			lastProbeAt: now,
			probeCount: entry.probeCount + 1,
		};
		const shouldRemind = now - entry.lastAlertAt >= ALERT_REMINDER_MS;
		const nextAlertAt = shouldRemind ? now : entry.lastAlertAt;
		await env.DB.prepare(
			"UPDATE ops_alert_state SET last_alert_at = ?, last_error = ? WHERE key = ?",
		)
			.bind(nextAlertAt, JSON.stringify(nextPayload), circuitKey(entry.provider))
			.run();
		openMap.set(entry.provider, {
			...entry,
			...nextPayload,
			lastAlertAt: nextAlertAt,
		});
		changed = true;

		if (shouldRemind && env.TELEGRAM_ALERT_BOT_URL) {
			const duration = formatOutageDuration(Math.max(1000, now - entry.openedAt));
			const reasonText = nextPayload.detail ? ` (${nextPayload.detail})` : "";
			await sendTelegram(
				env.TELEGRAM_ALERT_BOT_URL,
				`[CIRCUIT STILL OPEN] ${entry.provider} remains disabled after ${duration} (HTTP ${nextPayload.httpStatus}${reasonText}).`,
			).catch(() => {});
		}

		results.push({
			provider: entry.provider,
			action: "still_open",
			httpStatus: probe.httpStatus,
			detail: probe.detail,
		});
	}

	if (changed) {
		snapshot = openMap;
		snapshotLoadedAt = now;
		persistEdgeSnapshot(openMap, undefined, now);
	}
	return results;
}
