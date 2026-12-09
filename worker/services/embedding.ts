import type { Env } from "../shared/types.js";
import {
	DEEPINFRA_CONFIG,
	ModelRequestError,
	modelResponseIds,
	modelTimeout,
	postModelJson,
} from "./model-request.js";
import { type EmbeddingAttempt, type ModelUsageEvent, pricedModelUsage } from "./model-usage.js";

const EMBEDDING_PRICE_NANOS = { USD: 20, CNY: 140 } as const;
const DIMENSIONS = 2560;
const ROUND_TIMEOUTS_MS = [4_500, 5_500] as const;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const PERMANENT_ERROR_COOLDOWN_MS = 5 * 60_000;
const MAX_COOLDOWN_MS = 5 * 60_000;

export function embeddingUsage(
	inputTokens: unknown,
	currency: keyof typeof EMBEDDING_PRICE_NANOS = "USD",
) {
	return pricedModelUsage("embedding", inputTokens, currency, EMBEDDING_PRICE_NANOS[currency]);
}

const PROVIDERS = [
	{
		name: "DeepInfra",
		key: "DEEPINFRA_API_KEY",
		url: `${DEEPINFRA_CONFIG.BASE_URL}/v1/openai/embeddings`,
		currency: "USD",
	},
	{
		name: "SiliconFlow",
		key: "SILICONFLOW_API_KEY",
		url: "https://api.siliconflow.cn/v1/embeddings",
		currency: "CNY",
	},
] as const;
type Provider = (typeof PROVIDERS)[number];
interface EmbeddingResponse {
	data?: { embedding?: number[] }[];
	usage?: { prompt_tokens?: number };
}

// Per-isolate health cooldown: deprioritizes rate-limited or broken providers without permanently disabling them.
const providerCooldownUntil = new Map<Provider["name"], number>();

export function resetEmbeddingProviderHealth(): void {
	providerCooldownUntil.clear();
}

function normalizedVector(response: EmbeddingResponse) {
	const vector = response?.data?.[0]?.embedding;
	if (
		response?.data?.length !== 1 ||
		!Array.isArray(vector) ||
		vector.length !== DIMENSIONS ||
		!vector.every(Number.isFinite)
	) {
		throw new ModelRequestError("Invalid embedding vector", true);
	}
	const norm = Math.hypot(...vector);
	if (!norm || !Number.isFinite(norm)) throw new ModelRequestError("Invalid embedding norm", true);
	return vector.map((value) => value / norm);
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
	constructor(
		private readonly env: Pick<Env, Provider["key"]>,
		private readonly recordAttempt: (usage: ModelUsageEvent, attempt: EmbeddingAttempt) => void,
		private readonly requestId?: string,
	) {}

	async createEmbedding(
		text: string,
		signal?: AbortSignal,
		onFallback?: (reason: string) => void,
	): Promise<number[]> {
		signal?.throwIfAborted();
		const input = text?.trim();
		if (!input) throw new Error("Text cannot be empty for embedding generation");

		const configured = PROVIDERS.filter((provider) => Boolean(this.env[provider.key]));
		if (!configured.length) throw new Error("No embedding provider is configured");

		const now = Date.now();
		const healthy = configured.filter((p) => (providerCooldownUntil.get(p.name) ?? 0) <= now);
		const cooled = configured.filter((p) => (providerCooldownUntil.get(p.name) ?? 0) > now);
		const ordered = [...healthy, ...cooled];
		const primaryName = configured[0].name;

		const budget = modelTimeout(16_000, signal);
		const retryAt = new Map<Provider, number>();
		let attempts = 0;
		let fallbackNotified = false;
		let lastError = new Error("No embedding provider is configured");

		for (const timeoutMs of ROUND_TIMEOUTS_MS) {
			for (const provider of ordered) {
				const apiKey = this.env[provider.key];
				if (!apiKey || budget.aborted || Date.now() < (retryAt.get(provider) ?? 0)) continue;
				if (provider.name !== primaryName && configured.length > 1 && !fallbackNotified) {
					fallbackNotified = true;
					onFallback?.("EMBEDDING_FALLBACK");
				}
				const attemptSignal = modelTimeout(timeoutMs, budget);
				const started = Date.now();
				const event: EmbeddingAttempt = {
					outcome: "success",
					elapsed_ms: 0,
					provider: provider.name,
					attempt: ++attempts,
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
							encoding_format: "float",
							...(provider.name === "SiliconFlow" ? { dimensions: DIMENSIONS } : {}),
						},
						attemptSignal,
						(res) => {
							responseIds = modelResponseIds(res);
						},
					);
					const vector = normalizedVector(response);
					attemptSignal.throwIfAborted();
					providerCooldownUntil.delete(provider.name);
					return vector;
				} catch (error) {
					event.http_status = error instanceof ModelRequestError ? error.status : undefined;
					event.outcome = failureOutcome(error, attemptSignal, signal);
					if (event.outcome !== "cancelled" && event.outcome !== "timeout") {
						event.detail = compactErrorDetail(error, responseIds);
					}
					signal?.throwIfAborted();
					lastError = error instanceof Error ? error : new Error(String(error));
					if (error instanceof ModelRequestError) {
						const failedAt = Date.now();
						if (!error.retryable) {
							retryAt.set(provider, Infinity);
							providerCooldownUntil.set(provider.name, failedAt + PERMANENT_ERROR_COOLDOWN_MS);
						} else if (error.status === 429) {
							const until = Math.min(
								failedAt + MAX_COOLDOWN_MS,
								Math.max(error.retryAt ?? 0, failedAt + RATE_LIMIT_COOLDOWN_MS),
							);
							providerCooldownUntil.set(provider.name, until);
							// Avoid slamming a rate-limited provider twice within one search when an alternate exists.
							if (configured.length > 1 || error.retryAt) {
								retryAt.set(provider, error.retryAt ?? until);
							}
						} else if (error.retryAt) {
							retryAt.set(provider, error.retryAt);
							providerCooldownUntil.set(
								provider.name,
								Math.min(error.retryAt, failedAt + MAX_COOLDOWN_MS),
							);
						}
					}
				} finally {
					event.elapsed_ms = Date.now() - started;
					const log = { message: "embedding_attempt", request_id: this.requestId, ...event };
					if (event.outcome === "success") console.log(log);
					else console.warn(log);
					this.recordAttempt(
						embeddingUsage(response?.usage?.prompt_tokens, provider.currency),
						event,
					);
				}
			}
		}
		signal?.throwIfAborted();
		console.warn({ message: "embedding_exhausted", request_id: this.requestId, attempts });
		budget.throwIfAborted();
		throw lastError;
	}
}
