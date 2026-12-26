import {
	type EmbeddingConfig,
	embeddingCircuitId,
	embeddingProviders,
	embeddingUsage,
	openEmbeddingCircuits,
	type Provider,
} from "../services/embedding";
import { EMBEDDING_DIMENSIONS, normalizedVector } from "../services/model-contracts";
import { DEEPINFRA_CONFIG, ModelRequestError, postModelJson } from "../services/model-request";
import type { ModelUsageRecorder } from "../services/model-usage";
import { isFatalProviderStatus, tripProviderCircuit } from "../shared/provider-circuit";

const BUDGET_MS = 120_000;
interface EmbeddingBatch {
	data: { index: number; embedding: number[] | string }[];
	usage?: { prompt_tokens?: number };
}

async function encode(
	provider: Provider,
	texts: string[],
	env: EmbeddingConfig,
	timeoutMs: number,
	report: ModelUsageRecorder,
) {
	const started = Date.now();
	const signal = AbortSignal.timeout(timeoutMs);
	let tokens: number | undefined;
	let outcome = "success";
	let status: number | undefined;
	const apiKey = env[provider.key]!;
	try {
		const result = await postModelJson<EmbeddingBatch>(
			provider.url,
			apiKey,
			{
				model: DEEPINFRA_CONFIG.EMBEDDING_MODEL,
				input: texts,
				encoding_format: "float",
				...(provider.name === "SiliconFlow" ? { dimensions: EMBEDDING_DIMENSIONS } : {}),
			},
			signal,
		);
		tokens = result?.usage?.prompt_tokens;
		if (!Array.isArray(result?.data) || result.data.length !== texts.length)
			throw new ModelRequestError("Invalid embedding count", true);
		return result.data
			.sort((a, b) => a.index - b.index)
			.map((item, i) => {
				if (item?.index !== i) throw new ModelRequestError("Invalid embedding index", true);
				return normalizedVector(item.embedding);
			});
	} catch (error) {
		const modelError = error instanceof ModelRequestError ? error : null;
		status = modelError?.status;
		outcome = signal.aborted
			? "timeout"
			: status
				? "http_error"
				: modelError || error instanceof SyntaxError
					? "invalid_response"
					: "network_error";
		if (isFatalProviderStatus(status))
			await tripProviderCircuit(env.DB, undefined, {
				provider: embeddingCircuitId(provider),
				apiKey,
				httpStatus: status,
				alertUrl: env.TELEGRAM_ALERT_BOT_URL,
			});
		throw new ModelRequestError(
			status ? `HTTP ${status}` : (modelError?.message ?? "Embedding request failed"),
			modelError?.retryable ?? true,
			status,
			modelError?.retryAt,
		);
	} finally {
		report({
			...embeddingUsage(tokens, provider.currency),
			provider: provider.name,
			model: DEEPINFRA_CONFIG.EMBEDDING_MODEL,
			elapsedMs: Date.now() - started,
			timeoutMs,
			httpStatus: status,
			attemptOutcome: outcome,
		});
	}
}

// Retry only the unfinished prefix. A smaller backup must re-slice at exactly
// the first uncommitted index, including after a partial success.
export async function createEmbeddings(
	texts: string[],
	env: EmbeddingConfig,
	record?: ModelUsageRecorder,
) {
	const vectors: number[][] = [];
	const deadline = Date.now() + BUDGET_MS;
	if (!texts.length) return { vectors, error: null };
	const operationId = crypto.randomUUID();
	let attemptNo = 0;
	const report: ModelUsageRecorder = (event) =>
		record?.({ ...event, operationId, attemptNo: ++attemptNo });
	const providers = embeddingProviders(env);
	const blocked = await openEmbeddingCircuits(env, providers);
	const available = providers.filter((p) => !blocked.has(p.name));
	let failure = new Error(
		providers.length ? "All embedding circuits are open" : "Missing embedding credential",
	);
	for (const [index, provider] of available.entries()) {
		const backup = index + 1 < available.length;
		const maxAttempts = backup ? 2 : 5;
		let attempt = 0;
		while (vectors.length < texts.length && Date.now() < deadline) {
			const pending = texts.slice(vectors.length, vectors.length + provider.batchSize);
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			try {
				const result = await encode(provider, pending, env, Math.min(30_000, remaining), report);
				vectors.push(...result);
				attempt = 0;
			} catch (error) {
				failure = error instanceof Error ? error : Error("Embedding failed");
				if (!(error instanceof ModelRequestError) || !error.retryable || ++attempt >= maxAttempts)
					break;
				const delay = error.retryAt
					? Math.max(0, error.retryAt - Date.now())
					: 1000 * 2 ** (attempt - 1);
				if (delay >= deadline - Date.now() || (backup && delay > 1000)) break;
				await new Promise((resolve) => setTimeout(resolve, delay));
			}
		}
		if (vectors.length === texts.length) return { vectors, error: null };
	}
	return {
		vectors,
		error: Date.now() >= deadline ? Error("Embedding time budget exhausted") : failure,
	};
}
