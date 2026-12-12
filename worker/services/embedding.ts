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
const TOTAL_TIMEOUT_MS = 16_000;
const FINAL_ATTEMPT_RESERVE_MS = 3_000;

export function embeddingUsage(
	inputTokens: unknown,
	currency: keyof typeof EMBEDDING_PRICE_NANOS = "USD",
) {
	return pricedModelUsage("embedding", inputTokens, currency, EMBEDDING_PRICE_NANOS[currency]);
}

export const DEEPINFRA_EMBEDDINGS_URL = `${DEEPINFRA_CONFIG.BASE_URL}/v1/openai/embeddings`;
const PROVIDERS = [
	{
		name: "DeepInfra",
		key: "DEEPINFRA_API_KEY",
		url: DEEPINFRA_EMBEDDINGS_URL,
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
}

export function normalizedVector(vector: unknown) {
	if (!Array.isArray(vector) || vector.length !== DIMENSIONS || !vector.every(Number.isFinite)) {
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

		const finishBy = Date.now() + TOTAL_TIMEOUT_MS;
		const budget = modelTimeout(TOTAL_TIMEOUT_MS, signal);
		const rejected = new Set<Provider>();
		const eligible = (p: Provider) =>
			!rejected.has(p) && Date.now() >= (providerCooldownUntil.get(p.name) ?? 0);
		let attempts = 0;
		let fallbackNotified = false;
		let lastError = new Error("All embedding providers are cooling down");

		for (const [round, limit] of ROUND_TIMEOUTS_MS.entries()) {
			for (const [index, provider] of configured.entries()) {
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
					const vector = normalizedVector(
						response?.data?.length === 1 ? response.data[0]?.embedding : undefined,
					);
					attemptSignal.throwIfAborted();
					if ((providerCooldownUntil.get(provider.name) ?? 0) <= started)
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
						if (!error.retryable) rejected.add(provider);
						const until = cooldownUntil(error, Date.now());
						if (until)
							providerCooldownUntil.set(
								provider.name,
								Math.max(providerCooldownUntil.get(provider.name) ?? 0, until),
							);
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
