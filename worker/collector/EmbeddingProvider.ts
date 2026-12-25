import {
	DEEPINFRA_EMBEDDINGS_URL,
	EMBEDDING_DIMENSIONS,
	embeddingUsage,
	normalizedVector,
	SILICONFLOW_EMBEDDINGS_URL,
} from "../services/embedding";
import { DEEPINFRA_CONFIG, ModelRequestError, postModelJson } from "../services/model-request";
import type { ModelUsageRecorder } from "../services/model-usage";

const BUDGET_MS = 120_000;
const MAX_ATTEMPTS = 5;

export type CollectorEmbeddingCredentials =
	| string
	| {
			siliconFlowApiKey?: string;
			deepInfraApiKey?: string;
	  };

interface BatchProvider {
	readonly name: "SiliconFlow" | "DeepInfra";
	readonly url: string;
	readonly apiKey: string;
	readonly currency: "CNY" | "USD";
	readonly batchSize: number;
	readonly includeDimensions: boolean;
}

interface EmbeddingBatch {
	data: { index: number; embedding: number[] }[];
	usage?: { prompt_tokens?: number };
}

function resolveProviders(credentials: CollectorEmbeddingCredentials): BatchProvider[] {
	if (typeof credentials === "string") {
		return credentials
			? [
					{
						name: "DeepInfra",
						url: DEEPINFRA_EMBEDDINGS_URL,
						apiKey: credentials,
						currency: "USD",
						batchSize: 32,
						includeDimensions: false,
					},
				]
			: [];
	}
	const providers: BatchProvider[] = [];
	if (credentials.siliconFlowApiKey) {
		providers.push({
			name: "SiliconFlow",
			url: SILICONFLOW_EMBEDDINGS_URL,
			apiKey: credentials.siliconFlowApiKey,
			currency: "CNY",
			batchSize: 16,
			includeDimensions: true,
		});
	}
	if (credentials.deepInfraApiKey) {
		providers.push({
			name: "DeepInfra",
			url: DEEPINFRA_EMBEDDINGS_URL,
			apiKey: credentials.deepInfraApiKey,
			currency: "USD",
			batchSize: 32,
			includeDimensions: false,
		});
	}
	return providers;
}

async function encodeWithProvider(
	texts: string[],
	provider: BatchProvider,
	deadline: number,
	maxAttempts: number,
	record?: ModelUsageRecorder,
) {
	let failure = new Error("Embedding time budget exhausted");
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		let inputTokens: number | undefined;
		let delay: number;
		try {
			const result = await postModelJson<EmbeddingBatch>(
				provider.url,
				provider.apiKey,
				{
					model: DEEPINFRA_CONFIG.EMBEDDING_MODEL,
					input: texts,
					encoding_format: "float",
					...(provider.includeDimensions ? { dimensions: EMBEDDING_DIMENSIONS } : {}),
				},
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
			if (modelError?.retryable === false || attempt + 1 >= maxAttempts) break;
			delay =
				modelError?.retryAt && Number.isFinite(modelError.retryAt)
					? Math.max(0, modelError.retryAt - Date.now())
					: 1000 * 2 ** attempt;
		} finally {
			record?.({ ...embeddingUsage(inputTokens, provider.currency), provider: provider.name });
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
	credentials: CollectorEmbeddingCredentials,
	record?: ModelUsageRecorder,
) {
	const vectors: number[][] = [];
	const deadline = Date.now() + BUDGET_MS;
	const providers = resolveProviders(credentials);
	try {
		if (texts.length && providers.length === 0) throw Error("Missing embedding credential");
		let activeIndex = 0;
		for (let i = 0; i < texts.length; ) {
			const primary = providers[activeIndex]!;
			const slice = texts.slice(i, i + primary.batchSize);
			let lastError: unknown;
			let batchVectors: number[][] | null = null;
			for (let pIdx = activeIndex; pIdx < providers.length; pIdx++) {
				const provider = providers[pIdx]!;
				const attempts = pIdx < providers.length - 1 ? 2 : MAX_ATTEMPTS;
				try {
					batchVectors = await encodeWithProvider(slice, provider, deadline, attempts, record);
					activeIndex = pIdx;
					break;
				} catch (error) {
					lastError = error;
				}
			}
			if (!batchVectors) throw lastError ?? Error("Embedding failed");
			vectors.push(...batchVectors);
			i += slice.length;
		}
		return { vectors, error: null };
	} catch (error) {
		return { vectors, error: error instanceof Error ? error : Error("Embedding failed") };
	}
}
