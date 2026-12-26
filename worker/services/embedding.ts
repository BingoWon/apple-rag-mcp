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
import { EMBEDDING_DIMENSIONS as DIMENSIONS, singleVector } from "./model-contracts";
import {
	DEEPINFRA_CONFIG,
	ModelRequestError,
	modelResponseIds,
	modelTimeout,
	postModelJson,
} from "./model-request.js";
import { type EmbeddingAttempt, type ModelUsageEvent, pricedModelUsage } from "./model-usage.js";

const EMBEDDING_PRICE_NANOS = { USD: 20, CNY: 140 } as const;

const ROUND_TIMEOUTS_MS = [2_500, 3_500] as const;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const PERMANENT_ERROR_COOLDOWN_MS = 30 * 60_000;
const TOTAL_TIMEOUT_MS = 9_000;
const FINAL_ATTEMPT_RESERVE_MS = 2_500;
const DEFAULT_HEDGE_DELAY_MS = 800;
const DEFAULT_SELF_HEDGE_DELAY_MS = 1_400;
const EMBEDDING_CACHE_TTL_SECONDS = 86_400;

export function embeddingCircuitId(provider: Provider): CircuitProviderId {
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
		batchSize: 16,
	},
	{
		name: "DeepInfra",
		key: "DEEPINFRA_API_KEY",
		url: DEEPINFRA_EMBEDDINGS_URL,
		currency: "USD",
		batchSize: 32,
	},
] as const;
export type Provider = (typeof PROVIDERS)[number];
export type EmbeddingConfig = Partial<
	Pick<Env, Provider["key"] | "DB" | "TELEGRAM_ALERT_BOT_URL" | "EMBEDDING_PRIMARY">
>;
export function embeddingProviders(env: EmbeddingConfig) {
	const providers = PROVIDERS.filter((p) => env[p.key]);
	if (env.EMBEDDING_PRIMARY === "DeepInfra") providers.reverse();
	return providers;
}
export async function openEmbeddingCircuits(
	env: EmbeddingConfig,
	providers: Provider[],
	ctx?: WaitUntilContext,
) {
	const open = await loadOpenCircuits(env.DB, ctx);
	const blocked = new Set<Provider["name"]>();
	for (const p of providers)
		if (await isProviderCircuitOpen(open, embeddingCircuitId(p), env[p.key], env.DB, ctx))
			blocked.add(p.name);
	return blocked;
}

interface EmbeddingResponse {
	data?: { embedding?: number[] | string }[];
	usage?: { prompt_tokens?: number };
}

type AttemptOutcome =
	| { ok: true; vector: number[]; usage: ModelUsageEvent; event: EmbeddingAttempt }
	| {
			ok: false;
			error: unknown;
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
		private readonly env: EmbeddingConfig,
		private readonly recordAttempt: (usage: ModelUsageEvent, attempt: EmbeddingAttempt) => void,
		private readonly requestId?: string,
		private readonly ctx?: WaitUntilContext,
		private readonly hedgeDelayMs = DEFAULT_HEDGE_DELAY_MS,
		private readonly selfHedgeDelayMs = DEFAULT_SELF_HEDGE_DELAY_MS,
	) {}

	private pending?: Promise<unknown>;
	async drain() {
		await this.pending;
	}

	private emitAttempt(usage: ModelUsageEvent, event: EmbeddingAttempt): void {
		const log = { message: "embedding_attempt", request_id: this.requestId, ...event };
		if (event.outcome === "success" || event.outcome === "superseded") console.log(log);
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
			const vector = singleVector(response);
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
			if (superseded) event.outcome = "superseded";
			else {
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

		const configured = embeddingProviders(this.env);
		if (!configured.length) throw new Error("No embedding provider is configured");

		const cached = await readEdgeVector("embed-v1", input, DIMENSIONS);
		signal?.throwIfAborted();
		if (cached) {
			this.cacheHit = true;
			this.lastProvider = "cache";
			return cached;
		}

		const circuitOpen = await openEmbeddingCircuits(this.env, configured, this.ctx);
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

		const dispatch = (provider: Provider, ms: number) => {
			const controller = new AbortController();
			const done = this.runAttempt(
				provider,
				this.env[provider.key]!,
				input,
				ms,
				++attempts,
				budget,
				signal,
				rejected,
				controller.signal,
			).then((result) => {
				this.emitAttempt(result.usage, result.event);
				return result;
			});
			return { done, controller, provider };
		};
		const markFallback = () => {
			if (!fallbackNotified) {
				fallbackNotified = true;
				onFallback?.("EMBEDDING_FALLBACK");
			}
		};
		const success = (vector: number[], provider: Provider, hedged = false) => {
			this.lastProvider = (hedged ? "hedge:" : "") + provider.name;
			writeEdgeVector("embed-v1", input, vector, EMBEDDING_CACHE_TTL_SECONDS, this.ctx);
			return vector;
		};
		for (const [round, limit] of ROUND_TIMEOUTS_MS.entries()) {
			for (let index = 0; index < configured.length; index++) {
				const provider = configured[index];
				if (budget.aborted || !eligible(provider)) continue;
				const remaining = finishBy - Date.now();
				if (remaining <= 0) break;
				const backup = configured[1];
				const cross = index === 0 && backup && eligible(backup);
				const reserve = round === 1 && cross ? FINAL_ATTEMPT_RESERVE_MS : 0;
				const ms = Math.min(limit, Math.max(remaining - reserve, Math.ceil(remaining / 2)));
				if (index > 0) markFallback();
				const primary = dispatch(provider, ms);
				const delay = cross ? this.hedgeDelayMs : this.selfHedgeDelayMs;
				if (round === 0 && index === 0 && delay > 0 && ms > delay) {
					let timer: ReturnType<typeof setTimeout> | undefined;
					const slow = await Promise.race([
						primary.done.then(() => false),
						new Promise<boolean>((resolve) => {
							timer = setTimeout(() => resolve(true), delay);
						}),
					]);
					clearTimeout(timer);
					const other = cross ? backup : provider;
					const left = finishBy - Date.now();
					if (slow && eligible(other) && left > 0 && !budget.aborted) {
						const hedge = dispatch(other, Math.min(limit, left));
						if (cross) index++;
						const first = await Promise.race(
							[primary, hedge].map((call) => call.done.then((result) => ({ call, result }))),
						);
						const second = first.call === primary ? hedge : primary;
						if (first.result.ok) {
							second.controller.abort();
							// Persist the cancelled dispatch outside the response path.
							this.pending = second.done;
							this.ctx?.waitUntil(second.done);
							return success(first.result.vector, first.call.provider, first.call === hedge);
						}
						if (cross && first.call === primary) markFallback();
						const result = await second.done;
						if (result.ok) return success(result.vector, second.provider);
						if (cross) markFallback();
						signal?.throwIfAborted();
						lastError = result.error instanceof Error ? result.error : Error(String(result.error));
						continue;
					}
				}
				const result = await primary.done;
				if (result.ok) return success(result.vector, provider);
				signal?.throwIfAborted();
				lastError = result.error instanceof Error ? result.error : Error(String(result.error));
			}
		}
		signal?.throwIfAborted();
		console.warn({ message: "embedding_exhausted", request_id: this.requestId, attempts });
		budget.throwIfAborted();
		throw lastError;
	}
}
