import postgres from "postgres";
import { readCorpusStats } from "../../shared/corpus-stats.js";
import {
	isTransientPostgresConnectionError,
	retryTransientPostgres,
} from "../../shared/postgres-retry.js";
import { ApiErrorCode } from "../constants/error-codes";
import { createOpenAPIApp } from "../utils/openapi";

const app = createOpenAPIApp();
const CACHE_TTL_SECONDS = 3600;
const STALE_CACHE_TTL_SECONDS = 7200;

function createCacheKey(requestUrl: string, stale = false): Request {
	const url = new URL(requestUrl);
	url.pathname = "/api/stats/corpus";
	url.search = stale ? "?metrics=coverage&stale=1" : "?metrics=coverage";
	return new Request(url.toString(), { method: "GET" });
}

function createStatsResponse(
	data: Awaited<ReturnType<typeof readCorpusStats>>,
	ttlSeconds = CACHE_TTL_SECONDS,
): Response {
	return new Response(JSON.stringify({ success: true, data }), {
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": `public, max-age=${ttlSeconds}, s-maxage=${ttlSeconds}, stale-while-revalidate=300, stale-if-error=3600`,
		},
	});
}

app.get("/corpus", async (c) => {
	const cache = typeof caches !== "undefined" ? caches.default : null;
	const cacheKey = createCacheKey(c.req.url);
	const staleKey = createCacheKey(c.req.url, true);
	if (cache) {
		const cached = await cache.match(cacheKey);
		if (cached) return cached;
	}

	const queryStats = async () => {
		const sql = postgres({
			host: c.env.RAG_DB_HOST,
			port: Number.parseInt(c.env.RAG_DB_PORT || "5432", 10),
			database: c.env.RAG_DB_DATABASE,
			username: c.env.RAG_DB_USER,
			password: c.env.RAG_DB_PASSWORD || "",
			ssl: c.env.RAG_DB_SSLMODE !== "disable",
			max: 1,
			idle_timeout: 10,
			connect_timeout: 5,
			prepare: false,
			connection: {
				application_name: "apple-rag-stats",
				statement_timeout: 10_000,
			},
			transform: { undefined: null },
			onnotice: () => {},
		});
		try {
			return await readCorpusStats(sql);
		} finally {
			await sql.end({ timeout: 0 }).catch(() => {});
		}
	};

	try {
		const data = await retryTransientPostgres(queryStats, {
			maxAttempts: 2,
			baseDelayMs: 200,
		});

		const response = createStatsResponse(data);
		if (cache) {
			c.executionCtx.waitUntil(cache.put(cacheKey, response.clone()));
			c.executionCtx.waitUntil(
				cache.put(staleKey, createStatsResponse(data, STALE_CACHE_TTL_SECONDS)),
			);
		}
		return response;
	} catch (error) {
		console.error(
			`Corpus stats query failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		if (cache) {
			const stale = await cache.match(staleKey);
			if (stale) {
				const fallback = new Response(stale.body, stale);
				fallback.headers.set("X-Cache-Stale", "1");
				return fallback;
			}
		}
		const transient = isTransientPostgresConnectionError(error);
		return c.json(
			{
				success: false,
				error: {
					code: ApiErrorCode.INTERNAL_ERROR,
					message: "Failed to retrieve corpus statistics",
				},
			},
			transient ? 503 : 500,
			transient ? { "Retry-After": "30" } : undefined,
		);
	}
});

export default app;
