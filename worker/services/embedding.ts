import { readEdgeVector, writeEdgeVector } from "../shared/edge-cache.js";
import {
	type CircuitProviderId,
	isFatalProviderStatus,
	isProviderCircuitOpen,
	loadOpenCircuits,
	resetProviderCircuitCache,
	tripProviderCircuit,
} from "../shared/provider-circuit.js";
import type { Env } from "../shared/types.js";
import type { WaitUntilContext } from "./d1-utils.js";
import {
	DEEPINFRA_CONFIG,
	ModelRequestError,
	modelResponseIds,
	modelTimeout,
	postModelJson,
} from "./model-request.js";
import { type EmbeddingAttempt, type ModelUsageEvent, pricedModelUsage } from "./model-usage.js";

const EMBEDDING_PRICE_NANOS = { USD: 20, CNY: 140 } as const;
export const EMBEDDING_DIMENSIONS = 2560;
const DIMENSIONS = EMBEDDING_DIMENSIONS;
const ROUND_TIMEOUTS_MS = [2_500, 3_500] as const;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const PERMANENT_ERROR_COOLDOWN_MS = 30 * 60_000;
const TOTAL_TIMEOUT_MS = 9_000;
const FINAL_ATTEMPT_RESERVE_MS = 2_500;
const DEFAULT_HEDGE_DELAY_MS = 1_200;
const DEFAULT_SELF_HEDGE_DELAY_MS = 1_400;
const EMBEDDING_CACHE_TTL_SECONDS = 86_400;

function embeddingCircuitId(provider: Provider): CircuitProviderId {
	return provider.name === "DeepInfra" ? "embedding:DeepInfra" : "embedding:SiliconFlow";
}

export function embeddingUsage(
	inputTokens: unknown,
	currency: keyof typeof EMBEDDING_PRICE_NANOS = "USD",
) {
	return pricedModelUsage("embedding", inputTokens, currency, EMBEDDING_PRICE_NANOS[currency]);
}

export const DEEPINFRA_EMBEDDINGS_URL = `${DEEPINFRA_CONFIG.BASE_URL}/v1/openai/embeddings`;
export const SILICONFLOW_EMBEDDINGS_URL = "https://api.siliconflow.cn/v1/embeddings";
const PROVIDERS = [
	{
		name: "SiliconFlow",
		key: "SILICONFLOW_API_KEY",
		url: SILICONFLOW_EMBEDDINGS_URL,
		currency: "CNY",
	},
	{
		name: "DeepInfra",
		key: "DEEPINFRA_API_KEY",
		url: DEEPINFRA_EMBEDDINGS_URL,
		currency: "USD",
	},
] as const;
type Provider = (typeof PROVIDERS)[number];
interface EmbeddingResponse {
	data?: { embedding?: number[] | string }[];
	usage?: { prompt_tokens?: number };
}

type AttemptOutcome =
	| { ok: true; vector: number[]; usage: ModelUsageEvent; event: EmbeddingAttempt }
	| {
			ok: false;
			error: unknown;
			superseded: boolean;
			usage: ModelUsageEvent;
			event: EmbeddingAttempt;
	  };

// A request-specific rejection must not disable the provider for unrelated searches.
function cooldownUntil(error: ModelRequestError, now: number) {
	if (error.retryAt && Number.isFinite(error.retryAt) && error.retryAt > now) return error.retryAt;
	if (error.status === 429) return now + RATE_LIMIT_COOLDOWN_MS;
	if (error.status === 401 || error.status === 402 || error.status === 403)
		return now + PERMANENT_ERROR_COOLDOWN_MS;
	return 0;
}

const providerCooldownUntil = new Map<Provider["name"], number>();

export function resetEmbeddingProviderHealth(): void {
	providerCooldownUntil.clear();
	resetProviderCircuitCache();
}

function decodeEmbeddingValues(raw: unknown): number[] {
	if (Array.isArray(raw)) {
		if (raw.length !== DIMENSIONS || !raw.every(Number.isFinite)) {
			throw new ModelRequestError("Invalid embedding vector", true);
		}
		return raw as number[];
	}
	if (typeof raw === "string") {
		let binary: string;
		try {
			binary = atob(raw);
		} catch {
			throw new ModelRequestError("Invalid base64 embedding vector", true);
		}
		if (binary.length !== DIMENSIONS * Float32Array.BYTES_PER_ELEMENT) {
			throw new ModelRequestError("Invalid embedding vector", true);
		}
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		const view = new DataView(bytes.buffer);
		const values = new Array<number>(DIMENSIONS);
		for (let i = 0; i < DIMENSIONS; i++) {
			const value = view.getFloat32(i * 4, true);
			if (!Number.isFinite(value)) throw new ModelRequestError("Invalid embedding vector", true);
			values[i] = value;
		}
		return values;
	}
	throw new ModelRequestError("Invalid embedding vector", true);
}

export function normalizedVector(vector: unknown) {
	const values = decodeEmbeddingValues(vector);
	const norm = Math.hypot(...values);
	if (!norm || !Number.isFinite(norm)) throw new ModelRequestError("Invalid embedding norm", true);
	return values.map((value) => value / norm);
}

function failureOutcome(error: unknown, timeout: AbortSignal, caller?: AbortSignal) {
	if (caller?.aborted) return "cancelled";
	if (timeout.aborted) return "timeout";
	if (error instanceof ModelRequestError && error.status) return "http_error";
	if (error instanceof ModelRequestError || error instanceof SyntaxError) return "invalid_response";
	return "network_error";
}

function compactErrorDetail(error: unknown, responseIds: string): string | undefined {
	if (!(error instanceof Error)) return responseIds || undefined;
	const raw = error.message
		.replace(/^HTTP \d+:\s*/i, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 120);
	const parts = [raw, responseIds].filter(Boolean);
	return parts.length ? parts.join(" ") : undefined;
}

export class EmbeddingService {
	cacheHit = false;
	lastProvider?: string;

	constructor(
		private readonly env: Pick<Env, Provider["key"]> &
			Partial<Pick<Env, "DB" | "TELEGRAM_ALERT_BOT_URL">>,
		private readonly recordAttempt: (usage: ModelUsageEvent, attempt: EmbeddingAttempt) => void,
		private readonly requestId?: string,
		private readonly ctx?: WaitUntilContext,
		private readonly hedgeDelayMs = DEFAULT_HEDGE_DELAY_MS,
		private readonly selfHedgeDelayMs = DEFAULT_SELF_HEDGE_DELAY_MS,
	) {}

	private emitAttempt(usage: ModelUsageEvent, event: EmbeddingAttempt): void {
		const log = { message: "embedding_attempt", request_id: this.requestId, ...event };
		if (event.outcome === "success") console.log(log);
		else console.warn(log);
		this.recordAttempt(usage, event);
	}

	private async runAttempt(
		provider: Provider,
		apiKey: string,
		input: string,
		timeoutMs: number,
		attemptNo: number,
		budget: AbortSignal,
		caller: AbortSignal | undefined,
		rejected: Set<Provider>,
		supersededSignal?: AbortSignal,
	): Promise<AttemptOutcome> {
		const timeoutSignal = modelTimeout(timeoutMs, budget);
		const requestSignal = supersededSignal
			? AbortSignal.any([timeoutSignal, supersededSignal])
			: timeoutSignal;
		const started = Date.now();
		const event: EmbeddingAttempt = {
			outcome: "success",
			elapsed_ms: 0,
			provider: provider.name,
			attempt: attemptNo,
			timeout_ms: timeoutMs,
		};
		let response: EmbeddingResponse | undefined;
		let responseIds = "";
		try {
			response = await postModelJson<EmbeddingResponse>(
				provider.url,
				apiKey,
				{
					model: DEEPINFRA_CONFIG.EMBEDDING_MODEL,
					input,
					encoding_format: "base64",
					...(provider.name === "SiliconFlow" ? { dimensions: DIMENSIONS } : {}),
				},
				requestSignal,
				(res) => {
					responseIds = modelResponseIds(res);
				},
			);
			const vector = normalizedVector(
				response?.data?.length === 1 ? response.data[0]?.embedding : undefined,
			);
			requestSignal.throwIfAborted();
			if ((providerCooldownUntil.get(provider.name) ?? 0) <= started)
				providerCooldownUntil.delete(provider.name);
			event.elapsed_ms = Date.now() - started;
			return {
				ok: true,
				vector,
				usage: embeddingUsage(response?.usage?.prompt_tokens, provider.currency),
				event,
			};
		} catch (error) {
			event.elapsed_ms = Date.now() - started;
			const superseded = Boolean(
				supersededSignal?.aborted && !caller?.aborted && !timeoutSignal.aborted,
			);
			if (!superseded) {
				event.http_status = error instanceof ModelRequestError ? error.status : undefined;
				event.outcome = failureOutcome(error, timeoutSignal, caller);
				if (event.outcome !== "cancelled" && event.outcome !== "timeout") {
					event.detail = compactErrorDetail(error, responseIds);
				}
				if (error instanceof ModelRequestError && !caller?.aborted) {
					if (!error.retryable) rejected.add(provider);
					const until = cooldownUntil(error, Date.now());
					if (until)
						providerCooldownUntil.set(
							provider.name,
							Math.max(providerCooldownUntil.get(provider.name) ?? 0, until),
						);
					if (isFatalProviderStatus(error.status)) {
						await tripProviderCircuit(this.env.DB, this.ctx, {
							provider: embeddingCircuitId(provider),
							httpStatus: error.status,
							detail: event.detail,
							apiKey,
							alertUrl: this.env.TELEGRAM_ALERT_BOT_URL,
						});
					}
				}
			}
			return {
				ok: false,
				error,
				superseded,
				usage: embeddingUsage(response?.usage?.prompt_tokens, provider.currency),
				event,
			};
		}
	}

	async createEmbedding(
		text: string,
		signal?: AbortSignal,
		onFallback?: (reason: string) => void,
		deadlineSignal?: AbortSignal,
	): Promise<number[]> {
		this.cacheHit = false;
		this.lastProvider = undefined;
		signal?.throwIfAborted();
		deadlineSignal?.throwIfAborted();
		const input = text?.trim();
		if (!input) throw new Error("Text cannot be empty for embedding generation");

		const configured = PROVIDERS.filter((provider) => Boolean(this.env[provider.key]));
		if (!configured.length) throw new Error("No embedding provider is configured");

		const cached = await readEdgeVector("embed-v1", input, DIMENSIONS);
		signal?.throwIfAborted();
		if (cached) {
			this.cacheHit = true;
			this.lastProvider = "cache";
			return cached;
		}

		const openCircuits = await loadOpenCircuits(this.env.DB, this.ctx);
		const circuitOpen = new Set<Provider["name"]>();
		for (const provider of configured) {
			if (
				await isProviderCircuitOpen(
					openCircuits,
					embeddingCircuitId(provider),
					this.env[provider.key],
					this.env.DB,
					this.ctx,
				)
			) {
				circuitOpen.add(provider.name);
			}
		}

		const finishBy = Date.now() + TOTAL_TIMEOUT_MS;
		const baseBudget = modelTimeout(TOTAL_TIMEOUT_MS, signal);
		const budget = deadlineSignal ? AbortSignal.any([baseBudget, deadlineSignal]) : baseBudget;
		const rejected = new Set<Provider>();
		const eligible = (p: Provider) =>
			!rejected.has(p) &&
			!circuitOpen.has(p.name) &&
			Date.now() >= (providerCooldownUntil.get(p.name) ?? 0);
		let attempts = 0;
		let fallbackNotified = false;
		let lastError = new Error("All embedding providers are cooling down");

		for (const [round, limit] of ROUND_TIMEOUTS_MS.entries()) {
			let startIndex = 0;
			// Round 1 staggered hedging:
			// - If a healthy backup provider is available, hedge across providers after hedgeDelayMs.
			// - If the backup is unavailable/cooling down (e.g. HTTP 402), hedge against a sibling
			//   replica on the primary provider after selfHedgeDelayMs to escape GPU tail stragglers.
			const primary = configured[0];
			const secondary = configured[1];
			const crossProviderHedge =
				round === 0 &&
				Boolean(secondary) &&
				this.hedgeDelayMs > 0 &&
				eligible(primary) &&
				eligible(secondary);
			const sameProviderHedge =
				round === 0 && !crossProviderHedge && this.selfHedgeDelayMs > 0 && eligible(primary);
			if (crossProviderHedge || sameProviderHedge) {
				const hedgeProvider = crossProviderHedge ? secondary : primary;
				const activeHedgeDelayMs = crossProviderHedge ? this.hedgeDelayMs : this.selfHedgeDelayMs;
				const primaryKey = this.env[primary.key];
				const hedgeKey = this.env[hedgeProvider.key];
				const remaining = finishBy - Date.now();
				if (primaryKey && hedgeKey && !budget.aborted && remaining > 0) {
					const primaryTimeoutMs = Math.min(limit, Math.max(remaining, Math.ceil(remaining / 2)));
					const primaryCancel = new AbortController();
					const primaryPromise = this.runAttempt(
						primary,
						primaryKey,
						input,
						primaryTimeoutMs,
						++attempts,
						budget,
						signal,
						rejected,
						primaryCancel.signal,
					);

					let hedgeStarted = false;
					let hedgeCancel: AbortController | undefined;
					let hedgePromise: Promise<AttemptOutcome> | undefined;
					let hedgeTimer: ReturnType<typeof setTimeout> | undefined;

					const race = await new Promise<
						| {
								won: true;
								vector: number[];
								provider: Provider;
								hedged: boolean;
								outcome: Extract<AttemptOutcome, { ok: true }>;
								primaryFailed?: Extract<AttemptOutcome, { ok: false }>;
								hedgeFailed?: Extract<AttemptOutcome, { ok: false }>;
						  }
						| {
								won: false;
								primaryOutcome: Extract<AttemptOutcome, { ok: false }>;
								hedgeOutcome?: Extract<AttemptOutcome, { ok: false }>;
						  }
					>((resolve) => {
						let settled = false;
						let primaryOutcome: Extract<AttemptOutcome, { ok: false }> | undefined;
						let hedgeOutcome: Extract<AttemptOutcome, { ok: false }> | undefined;

						const win = (
							provider: Provider,
							hedged: boolean,
							outcome: Extract<AttemptOutcome, { ok: true }>,
						) => {
							if (settled) return;
							settled = true;
							if (hedgeTimer) clearTimeout(hedgeTimer);
							if (hedged) primaryCancel.abort();
							else hedgeCancel?.abort();
							resolve({
								won: true,
								vector: outcome.vector,
								provider,
								hedged,
								outcome,
								primaryFailed: primaryOutcome,
								hedgeFailed: hedgeOutcome,
							});
						};

						const maybeLose = () => {
							if (settled) return;
							if (primaryOutcome && (!hedgeStarted || hedgeOutcome)) {
								settled = true;
								if (hedgeTimer) clearTimeout(hedgeTimer);
								resolve({ won: false, primaryOutcome, hedgeOutcome });
							}
						};

						void primaryPromise.then((res) => {
							if (res.ok) {
								win(primary, false, res);
								return;
							}
							primaryOutcome = res;
							if (!hedgeStarted && hedgeTimer) clearTimeout(hedgeTimer);
							if (signal?.aborted || budget.aborted) hedgeCancel?.abort();
							maybeLose();
						});

						if (remaining > activeHedgeDelayMs) {
							hedgeTimer = setTimeout(() => {
								if (
									settled ||
									primaryOutcome ||
									budget.aborted ||
									signal?.aborted ||
									!eligible(hedgeProvider)
								)
									return;
								const hedgeRemaining = finishBy - Date.now();
								if (hedgeRemaining <= 0) return;
								hedgeStarted = true;
								hedgeCancel = new AbortController();
								const hedgeTimeoutMs = Math.min(
									limit,
									Math.max(hedgeRemaining, Math.ceil(hedgeRemaining / 2)),
								);
								hedgePromise = this.runAttempt(
									hedgeProvider,
									hedgeKey,
									input,
									hedgeTimeoutMs,
									++attempts,
									budget,
									signal,
									rejected,
									hedgeCancel.signal,
								);
								void hedgePromise.then((res) => {
									if (res.ok) {
										win(hedgeProvider, true, res);
										return;
									}
									hedgeOutcome = res;
									if (!res.superseded) {
										console.warn({
											message: "embedding_hedge_failed",
											request_id: this.requestId,
											...res.event,
										});
									}
									maybeLose();
								});
							}, activeHedgeDelayMs);
						}
					});

					if (race.won) {
						if (race.primaryFailed) {
							this.emitAttempt(race.primaryFailed.usage, race.primaryFailed.event);
							if (crossProviderHedge && !fallbackNotified) {
								fallbackNotified = true;
								onFallback?.("EMBEDDING_FALLBACK");
							}
						}
						// Surface fatal auth/billing failures (e.g. backup HTTP 402 insufficient balance)
						// even when the primary provider eventually wins, so alerts fire immediately.
						if (
							!race.hedged &&
							race.hedgeFailed &&
							!race.hedgeFailed.superseded &&
							isFatalProviderStatus(race.hedgeFailed.event.http_status)
						) {
							this.emitAttempt(race.hedgeFailed.usage, race.hedgeFailed.event);
						}
						this.emitAttempt(race.outcome.usage, race.outcome.event);
						const loser = race.hedged ? primaryPromise : hedgePromise;
						if (loser) this.ctx?.waitUntil(loser.catch(() => {}));
						this.lastProvider = race.hedged
							? race.primaryFailed
								? race.provider.name
								: `hedge:${race.provider.name}`
							: race.provider.name;
						writeEdgeVector("embed-v1", input, race.vector, EMBEDDING_CACHE_TTL_SECONDS, this.ctx);
						return race.vector;
					}

					this.emitAttempt(race.primaryOutcome.usage, race.primaryOutcome.event);
					if (race.hedgeOutcome) {
						if (crossProviderHedge && !fallbackNotified) {
							fallbackNotified = true;
							onFallback?.("EMBEDDING_FALLBACK");
						}
						this.emitAttempt(race.hedgeOutcome.usage, race.hedgeOutcome.event);
					}
					signal?.throwIfAborted();
					const latestError = race.hedgeOutcome
						? race.hedgeOutcome.error
						: race.primaryOutcome.error;
					lastError = latestError instanceof Error ? latestError : new Error(String(latestError));
					// Skip primary (already tried), and skip secondary too if cross-provider hedge already ran.
					startIndex = crossProviderHedge && race.hedgeOutcome ? 2 : 1;
				}
			}

			for (let index = startIndex; index < configured.length; index++) {
				const provider = configured[index];
				const apiKey = this.env[provider.key];
				if (!apiKey || budget.aborted || !eligible(provider)) continue;
				const remaining = finishBy - Date.now();
				if (remaining <= 0) break;
				// Keep the last provider viable when both first attempts consumed their full budget.
				const reserve =
					round === 1 && index === 0 && configured[1] && eligible(configured[1])
						? FINAL_ATTEMPT_RESERVE_MS
						: 0;
				const timeoutMs = Math.min(limit, Math.max(remaining - reserve, Math.ceil(remaining / 2)));
				if (index > 0 && !fallbackNotified) {
					fallbackNotified = true;
					onFallback?.("EMBEDDING_FALLBACK");
				}
				const outcome = await this.runAttempt(
					provider,
					apiKey,
					input,
					timeoutMs,
					++attempts,
					budget,
					signal,
					rejected,
				);
				this.emitAttempt(outcome.usage, outcome.event);
				if (outcome.ok) {
					this.lastProvider = provider.name;
					writeEdgeVector("embed-v1", input, outcome.vector, EMBEDDING_CACHE_TTL_SECONDS, this.ctx);
					return outcome.vector;
				}
				signal?.throwIfAborted();
				lastError =
					outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
			}
		}
		signal?.throwIfAborted();
		console.warn({ message: "embedding_exhausted", request_id: this.requestId, attempts });
		budget.throwIfAborted();
		throw lastError;
	}
}
