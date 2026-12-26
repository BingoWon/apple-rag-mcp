/** Hybrid retrieval. Keep semantic candidates first and rank one document per URL. */
import type {
	AdditionalUrl,
	EmbeddingService,
	SearchOptions,
	SearchResult,
} from "../services/types.js";
import { logger } from "../shared/logger.js";
import type { RequestTiming } from "../shared/timing.js";
import type { DatabaseService } from "./database.js";
import type { RerankerService } from "./reranker.js";

export interface SearchEngineResult {
	results: SearchResult[];
	additionalUrls: AdditionalUrl[];
	degradations: string[];
	top1Score?: number | null;
}

const DEFAULT_SEMANTIC_FALLBACK_DEADLINE_MS = 3_200;

export class SearchEngine {
	constructor(
		private database: DatabaseService,
		private embedding: EmbeddingService,
		private reranker: RerankerService,
		private semanticFallbackDeadlineMs = DEFAULT_SEMANTIC_FALLBACK_DEADLINE_MS,
	) {}

	/**
	 * Execute hybrid search optimized for Apple Developer Documentation
	 */
	async search(query: string, options: SearchOptions = {}): Promise<SearchEngineResult> {
		const { resultCount = 4, signal, timing } = options;
		signal?.throwIfAborted();
		const candidateCount = resultCount * 4;
		const degradations: string[] = [];
		const onFallback = (reason: string) => {
			degradations.push(reason);
		};

		const searchStart = Date.now();
		const semanticDeadline = new AbortController();
		let semanticSettled = false;
		let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
		const clearFallbackTimer = () => {
			if (fallbackTimer !== undefined) {
				clearTimeout(fallbackTimer);
				fallbackTimer = undefined;
			}
		};

		const semanticPromise = this.getSemanticCandidates(
			query,
			candidateCount,
			signal,
			onFallback,
			timing,
			semanticDeadline.signal,
		).finally(() => {
			semanticSettled = true;
			clearFallbackTimer();
		});

		// When lexical/exact-symbol search already returned enough candidates, cap how long
		// a degraded embedding provider may stall the request before proceeding to reranking.
		const keywordPromise = this.getKeywordCandidates(query, candidateCount, timing, signal).then(
			(results) => {
				if (
					!semanticSettled &&
					results.length >= resultCount &&
					this.semanticFallbackDeadlineMs > 0 &&
					!semanticDeadline.signal.aborted &&
					!signal?.aborted
				) {
					const remaining = this.semanticFallbackDeadlineMs - (Date.now() - searchStart);
					const trigger = () => {
						if (!semanticSettled && !semanticDeadline.signal.aborted && !signal?.aborted) {
							semanticDeadline.abort(
								new DOMException("Semantic search fallback deadline exceeded", "TimeoutError"),
							);
						}
					};
					if (remaining <= 0) trigger();
					else fallbackTimer = setTimeout(trigger, remaining);
				}
				return results;
			},
		);

		const [semanticOutcome, keywordOutcome] = await Promise.allSettled([
			semanticPromise,
			keywordPromise,
		]);
		clearFallbackTimer();
		signal?.throwIfAborted();

		if (semanticOutcome.status === "rejected" && keywordOutcome.status === "rejected") {
			throw new AggregateError(
				[semanticOutcome.reason, keywordOutcome.reason],
				"Semantic and keyword retrieval both failed",
			);
		}

		const semanticResults = semanticOutcome.status === "fulfilled" ? semanticOutcome.value : [];
		const keywordResults = keywordOutcome.status === "fulfilled" ? keywordOutcome.value : [];

		if (semanticOutcome.status === "rejected") {
			degradations.push("SEMANTIC_UNAVAILABLE");
			logger.warn(`Semantic retrieval unavailable: ${String(semanticOutcome.reason)}`);
		}
		if (keywordOutcome.status === "rejected") {
			degradations.push("KEYWORD_UNAVAILABLE");
			logger.warn(`Keyword retrieval unavailable: ${String(keywordOutcome.reason)}`);
		}

		const processedResults = this.mergeByUrl([...semanticResults, ...keywordResults]);

		if (processedResults.length === 0) {
			return { results: [], additionalUrls: [], degradations, top1Score: null };
		}

		let order: number[];
		let top1Score: number | null = null;

		try {
			const rerankStart = Date.now();
			const rankedDocuments = await this.reranker.rerank(
				query,
				processedResults.map(({ content, title, url }) => ({ content, title, url })),
				Math.min(resultCount, processedResults.length),
				signal,
				onFallback,
			);
			timing?.add("rerank", Date.now() - rerankStart);
			signal?.throwIfAborted();

			order = rankedDocuments.map((doc) => doc.originalIndex);
			const topScore = rankedDocuments[0]?.relevanceScore;
			if (typeof topScore === "number" && Number.isFinite(topScore)) {
				top1Score = Math.round(topScore * 1000) / 1000;
			}
		} catch (error) {
			signal?.throwIfAborted();
			degradations.push("RERANKING_UNAVAILABLE");
			logger.error(
				`Reranking failed, falling back to original order (query_length: ${query.length}, candidates: ${processedResults.length}): ${error instanceof Error ? error.message : String(error)}`,
			);

			order = processedResults.slice(0, resultCount).map((_, i) => i);
		}
		const finalResults = order.map((index) => processedResults[index]);
		const selected = new Set(order);
		const additionalUrls = processedResults
			.filter((_, i) => !selected.has(i))
			.slice(0, 10)
			.map(({ url, title, contentLength }) => ({ url, title, characterCount: contentLength }));

		return {
			results: finalResults,
			additionalUrls,
			degradations: [...new Set(degradations)],
			top1Score,
		};
	}

	/**
	 * Retrieve semantic search candidates
	 */
	private async getSemanticCandidates(
		query: string,
		resultCount: number,
		signal?: AbortSignal,
		onFallback?: (reason: string) => void,
		timing?: RequestTiming,
		deadlineSignal?: AbortSignal,
	): Promise<SearchResult[]> {
		const startTime = Date.now();

		const embedStart = Date.now();
		const queryEmbedding = await this.embedding.createEmbedding(
			query,
			signal,
			onFallback,
			deadlineSignal,
		);
		const providerDesc =
			"lastProvider" in this.embedding && typeof this.embedding.lastProvider === "string"
				? this.embedding.lastProvider
				: undefined;
		timing?.add("embed", Date.now() - embedStart, providerDesc);
		signal?.throwIfAborted();
		deadlineSignal?.throwIfAborted();

		const vectorSignal =
			signal && deadlineSignal
				? AbortSignal.any([signal, deadlineSignal])
				: (signal ?? deadlineSignal);
		const retrieve = () =>
			this.database.semanticSearch(queryEmbedding, { resultCount, signal: vectorSignal });
		const results = await (timing ? timing.measure("vec", retrieve) : retrieve());

		logger.info(
			`Semantic search completed (${((Date.now() - startTime) / 1000).toFixed(1)}s): ${results.length} results`,
		);

		return results;
	}

	/**
	 * Retrieve keyword search candidates
	 */
	private async getKeywordCandidates(
		query: string,
		resultCount: number,
		timing?: RequestTiming,
		signal?: AbortSignal,
	): Promise<SearchResult[]> {
		const startTime = Date.now();
		const retrieve = () => this.database.keywordSearch(query, { resultCount, signal });
		const results = await (timing ? timing.measure("kw", retrieve) : retrieve());

		logger.info(
			`Keyword search completed (${((Date.now() - startTime) / 1000).toFixed(1)}s): ${results.length} results`,
		);

		return results;
	}

	private mergeByUrl(results: SearchResult[]): SearchResult[] {
		const urlGroups = new Map<string, SearchResult[]>();
		const seen = new Set<string>();

		for (const result of results) {
			if (seen.has(result.id)) continue;
			seen.add(result.id);
			if (!urlGroups.has(result.url)) {
				urlGroups.set(result.url, []);
			}
			urlGroups.get(result.url)!.push(result);
		}

		return Array.from(urlGroups.values()).map((group) => {
			const primary = group[0];
			const title = primary.title || "";

			// Sort and merge chunks by original index to maintain proper content order
			group.sort((a, b) => a.chunk_index - b.chunk_index);
			const chunkIndices = group.map((r) => r.chunk_index);
			const mergedContent = group.map((r) => r.content).join("\n\n---\n\n");

			// Keep the real total_chunks so downstream completeness checks match mergedChunkIndices.
			const chunk_index = chunkIndices[0];
			const total_chunks = primary.total_chunks;

			return {
				id: primary.id,
				url: primary.url,
				title,
				content: mergedContent,
				mergedChunkIndices: chunkIndices.length > 1 ? chunkIndices : undefined,
				contentLength: mergedContent.length,
				chunk_index,
				total_chunks,
			};
		});
	}
}
