import { DEEPINFRA_EMBEDDINGS_URL, embeddingUsage, normalizedVector } from "../services/embedding";
import { DEEPINFRA_CONFIG, ModelRequestError, postModelJson } from "../services/model-request";
import type { ModelUsageRecorder } from "../services/model-usage";

const BATCH_SIZE = 32;
const BUDGET_MS = 120_000;
const MAX_ATTEMPTS = 5;

interface EmbeddingBatch {
	data: { index: number; embedding: number[] }[];
	usage?: { prompt_tokens?: number };
}

async function encode(
	texts: string[],
	apiKey: string,
	deadline: number,
	record?: ModelUsageRecorder,
) {
	let failure = new Error("Embedding time budget exhausted");
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		let inputTokens: number | undefined;
		let delay: number;
		try {
			const result = await postModelJson<EmbeddingBatch>(
				DEEPINFRA_EMBEDDINGS_URL,
				apiKey,
				{ model: DEEPINFRA_CONFIG.EMBEDDING_MODEL, input: texts, encoding_format: "float" },
				AbortSignal.timeout(Math.min(30_000, remaining)),
			);
			inputTokens = result?.usage?.prompt_tokens;
			if (!Array.isArray(result?.data) || result.data.length !== texts.length)
				throw Error("Invalid embedding count");
			return result.data
				.sort((a, b) => a.index - b.index)
				.map((item, i) => {
					if (item.index !== i) throw Error("Invalid embedding index");
					return normalizedVector(item.embedding);
				});
		} catch (error) {
			const modelError = error instanceof ModelRequestError ? error : null;
			failure = Error(
				modelError?.status
					? `HTTP ${modelError.status}`
					: (modelError?.message ?? "Embedding request failed"),
			);
			if (modelError?.retryable === false || attempt + 1 >= MAX_ATTEMPTS) break;
			delay =
				modelError?.retryAt && Number.isFinite(modelError.retryAt)
					? Math.max(0, modelError.retryAt - Date.now())
					: 1000 * 2 ** attempt;
		} finally {
			record?.(embeddingUsage(inputTokens));
		}
		if (delay >= deadline - Date.now()) break;
		await new Promise((resolve) => setTimeout(resolve, delay));
	}
	throw failure;
}

// Keep the completed prefix on partial failure. The collector commits only whole
// documents, including unchanged pages that do not need an embedding at all.
export async function createEmbeddings(
	texts: string[],
	apiKey: string,
	record?: ModelUsageRecorder,
) {
	const vectors: number[][] = [];
	const deadline = Date.now() + BUDGET_MS;
	try {
		if (texts.length && !apiKey) throw Error("Missing embedding credential");
		for (let i = 0; i < texts.length; i += BATCH_SIZE) {
			vectors.push(...(await encode(texts.slice(i, i + BATCH_SIZE), apiKey, deadline, record)));
		}
		return { vectors, error: null };
	} catch (error) {
		return { vectors, error: error instanceof Error ? error : Error("Embedding failed") };
	}
}
