import type { WaitUntilContext } from "../services/d1-utils.js";
import { createModelAlertReporter } from "../services/model-alerts.js";
import type {
	AppConfig,
	CachedSearchPayload,
	RAGQuery,
	RAGResult,
	SearchTrace,
} from "../services/types.js";
import { readEdgeJsonWithStale, writeEdgeJsonWithStale } from "../shared/edge-cache.js";
import { logger } from "../shared/logger.js";
import type { Env } from "../shared/types.js";
import { DatabaseService } from "./database.js";
import { EmbeddingService } from "./embedding.js";
import { createModelUsageRecorder, type EmbeddingAttempt } from "./model-usage.js";
import { RerankerService, rankingRoute } from "./reranker.js";
import { SearchEngine } from "./search-engine.js";

export const SEARCH_CACHE = "search-v3";
const SEARCH_CACHE_TTL_SECONDS = 180;
const SEARCH_STALE_TTL_SECONDS = 86_400;
const EMBEDDING_RECOVERY_WINDOW_MS = 10 * 60_000;
const EMBEDDING_RECOVERY_ALERT_THRESHOLD = 3;
const embeddingRecoveryHistory = new Map<string, number[]>();

export function resetEmbeddingRecoveryAlerts(): void {
	embeddingRecoveryHistory.clear();
}

function recordEmbeddingRecovery(key: string, now = Date.now()): number {
	const cutoff = now - EMBEDDING_RECOVERY_WINDOW_MS;
	const recent = (embeddingRecoveryHistory.get(key) ?? []).filter((ts) => ts >= cutoff);
	recent.push(now);
	if (embeddingRecoveryHistory.size >= 64 && !embeddingRecoveryHistory.has(key)) {
		embeddingRecoveryHistory.delete(embeddingRecoveryHistory.keys().next().value!);
	}
	embeddingRecoveryHistory.set(key, recent);
	return recent.length;
}

export function searchCacheKey(
	country: string | undefined,
	resultCount: number,
	trimmedQuery: string,
): string {
	return JSON.stringify([rankingRoute(country), resultCount, trimmedQuery]);
}

export class RAGService {
	readonly database: DatabaseService;
	private readonly reportFailure: ReturnType<typeof createModelAlertReporter>;

	constructor(
		config: AppConfig,
		private readonly env: Env,
		private readonly ctx: WaitUntilContext,
		private readonly channel: "mcp" | "cli",
	) {
		this.reportFailure = createModelAlertReporter(env, ctx, channel);
		this.database = new DatabaseService(config);
	}

	async query(request: RAGQuery): Promise<RAGResult> {
		const startTime = Date.now();
		const { query, result_count = 4, signal } = request;
		signal?.throwIfAborted();

		if (!query?.trim()) {
			throw new Error("Search query cannot be empty");
		}

		const trimmedQuery = query.trim();
		if (trimmedQuery.length > 10000) {
			throw new Error("Search query exceeds 10,000 characters");
		}

		const resultCount = Math.min(Math.max(result_count, 1), 10);
		const trace = request.trace ?? { requestId: crypto.randomUUID() };
		const cacheKey = searchCacheKey(trace.country, resultCount, trimmedQuery);
		const cacheStart = Date.now();
		const cached = request.prefetchedCache
			? await request.prefetchedCache
			: await readEdgeJsonWithStale<CachedSearchPayload>(SEARCH_CACHE, cacheKey);
		signal?.throwIfAborted();
		if (
			cached.state === "fresh" &&
			Array.isArray(cached.value?.results) &&
			cached.value.results.length > 0
		) {
			request.timing?.add("cache", Date.now() - cacheStart, "search");
			return {
				success: true,
				degradations: [],
				query: trimmedQuery,
				results: cached.value.results,
				additionalUrls: cached.value.additionalUrls ?? [],
				count: cached.value.results.length,
				processing_time_ms: Date.now() - startTime,
				cacheHit: true,
				top1Score: cached.value.top1Score ?? null,
			};
		}

		const usage = createModelUsageRecorder(this.env.DB, this.channel, trace.requestId);
		const attempts: EmbeddingAttempt[] = [];
		const embedding = new EmbeddingService(
			this.env,
			(event, attempt) => {
				attempts.push(attempt);
				usage.record(event, attempt);
			},
			trace.requestId,
			this.ctx,
		);
		let ranking: { key: string; message: string } | undefined;
		const reranker = new RerankerService(
			this.env,
			(key, message) => {
				ranking = { key, message };
			},
			usage.record,
			trace.country,
			this.ctx,
		);
		let result: RAGResult | undefined;
		let fatalError: unknown;
		try {
			const search = await new SearchEngine(this.database, embedding, reranker).search(
				trimmedQuery,
				{ resultCount, signal, timing: request.timing },
			);
			signal?.throwIfAborted();
			const { results } = search;
			const elapsed = Date.now() - startTime;
			logger.info(
				`RAG query completed (${(elapsed / 1000).toFixed(1)}s) - results: ${results.length}`,
			);
			if (search.degradations.length === 0 && results.length > 0) {
				writeEdgeJsonWithStale(
					SEARCH_CACHE,
					cacheKey,
					{
						results,
						additionalUrls: search.additionalUrls,
						top1Score: search.top1Score ?? null,
					},
					SEARCH_CACHE_TTL_SECONDS,
					SEARCH_STALE_TTL_SECONDS,
					this.ctx,
				);
			}
			result = {
				success: true,
				degradations: search.degradations,
				query: trimmedQuery,
				results,
				additionalUrls: search.additionalUrls,
				count: results.length,
				processing_time_ms: elapsed,
				cacheHit: false,
				top1Score: search.top1Score ?? null,
			};
			return result;
		} catch (error) {
			fatalError = error;
			if (
				!signal?.aborted &&
				cached.state === "stale" &&
				Array.isArray(cached.value?.results) &&
				cached.value.results.length > 0
			) {
				logger.warn("Search upstream failed; serving stale edge cache fallback.");
				request.timing?.add("cache", 0, "stale");
				result = {
					success: true,
					degradations: ["STALE_CACHE_FALLBACK"],
					query: trimmedQuery,
					results: cached.value.results,
					additionalUrls: cached.value.additionalUrls ?? [],
					count: cached.value.results.length,
					processing_time_ms: Date.now() - startTime,
					cacheHit: true,
					top1Score: cached.value.top1Score ?? null,
				};
				return result;
			}
			throw error;
		} finally {
			this.ctx.waitUntil(embedding.drain().then(() => usage.flush()));
			if (!signal?.aborted)
				this.reportOutcome(
					trace,
					attempts,
					embedding.cacheHit,
					ranking,
					result,
					fatalError,
					Date.now() - (request.startedAt ?? startTime),
				);
		}
	}

	private reportOutcome(
		trace: SearchTrace,
		attempts: EmbeddingAttempt[],
		embeddingCacheHit: boolean,
		ranking: { key: string; message: string } | undefined,
		result: RAGResult | undefined,
		fatalError: unknown,
		elapsedMs: number,
	) {
		const embeddingIssue =
			!embeddingCacheHit &&
			(!attempts.length ||
				attempts.some(
					(attempt) => attempt.outcome !== "success" && attempt.outcome !== "superseded",
				));
		const lostPath = result?.degradations.find((reason) => reason.endsWith("_UNAVAILABLE"));
		if (!embeddingIssue && !ranking && result && !lostPath) return;
		let status = "Search completed";
		if (!result) status = "Search failed";
		else if (result.degradations.includes("SEMANTIC_UNAVAILABLE")) status = "Keyword-only search";
		else if (result.degradations.includes("KEYWORD_UNAVAILABLE")) status = "Semantic-only search";
		else if (result.degradations.includes("RERANKING_UNAVAILABLE"))
			status = "Search completed without reranking";
		else if (embeddingIssue) status = "Search completed after embedding recovery";
		const lines = [`${status}: results=${result?.count ?? 0}, elapsed_ms=${elapsedMs}`];
		if (embeddingIssue) {
			const steps = attempts.map((a) => {
				const statusText = a.http_status ? `HTTP ${a.http_status}` : a.outcome;
				const detail = a.detail ? ` [${a.detail}]` : "";
				return `#${a.attempt} ${a.provider} ${statusText} (${a.elapsed_ms}ms)${detail}`;
			});
			lines.push(
				`Embedding: ${steps.join(" → ") || "no eligible provider (cooldown or missing configuration)"}`,
			);
		}
		if (!result && fatalError) {
			const detail =
				fatalError instanceof AggregateError && fatalError.errors.length > 0
					? fatalError.errors.map((e) => (e instanceof Error ? e.message : String(e))).join(" | ")
					: fatalError instanceof Error
						? fatalError.message
						: String(fatalError);
			lines.push(`Failure: ${detail.slice(0, 400)}`);
		}
		if (ranking) lines.push(ranking.message);
		const dbAlertKey = lostPath ?? (!result && !embeddingIssue ? "database:search_failed" : null);
		const embeddingAlertKey = embeddingIssue
			? `embedding:${
					attempts
						.filter((a) => a.outcome !== "success")
						.map((a) => `${a.provider}:${a.http_status ?? a.outcome}`)
						.join(",") || "none"
				}:${result ? (result.count > 0 ? "hits" : "empty") : "failed"}`
			: null;
		// Suppress Telegram noise on isolated self-healed embedding recoveries when the backup
		// provider already returned a valid vector and ranking/retrieval completed cleanly.
		// Still log to Workers observability and alert if recoveries become sustained (>= 3 in 10m).
		if (result && !lostPath && !ranking && embeddingIssue && embeddingAlertKey) {
			const count = recordEmbeddingRecovery(embeddingAlertKey);
			if (count < EMBEDDING_RECOVERY_ALERT_THRESHOLD) {
				logger.warn(
					`[${this.channel.toUpperCase()}][MODEL] ${lines.join(" | ")} request_id=${trace.requestId} (self-healed ${count}/${EMBEDDING_RECOVERY_ALERT_THRESHOLD})`,
				);
				return;
			}
			lines[0] = `Sustained embedding recovery (${count}x/10m): results=${result.count}, elapsed_ms=${elapsedMs}`;
		}
		const key = [ranking?.key, embeddingAlertKey, dbAlertKey, status].filter(Boolean).join(":");
		this.reportFailure(key, lines.join("\n"), trace);
	}
}
