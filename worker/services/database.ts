/**
 * PostgreSQL Database Service with pgvector
 * Optimized for Cloudflare Workers with external database connection
 */
import postgres from "postgres";
import type { BrowseInput } from "../../shared/browse.js";
import type { AppConfig, SearchOptions, SearchResult } from "../services/types.js";
import { logger } from "../shared/logger.js";
import {
	isConnectTimeoutError,
	isTransientPostgresConnectionError,
} from "../shared/postgres-retry.js";
import { isDocCPage } from "../shared/url-utils.js";
import { browseCatalog, type CatalogPage } from "./catalog.js";
import type { StoredWebPage } from "./page-reader.js";

const KEYWORD_STOPWORDS = new Set([
	"a",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"by",
	"can",
	"do",
	"does",
	"for",
	"from",
	"get",
	"how",
	"in",
	"into",
	"is",
	"it",
	"not",
	"of",
	"on",
	"or",
	"set",
	"that",
	"the",
	"this",
	"to",
	"use",
	"using",
	"what",
	"when",
	"where",
	"which",
	"with",
]);

/**
 * Extract exact API symbol keys (lowercased, pre-paren) to match against the
 * hash index `idx_chunks_symbol`. Always includes the whole trimmed query, plus
 * up to 4 technical CamelCase / `@Attribute` / dotted identifiers inside long queries.
 */
export function extractSymbolCandidates(query: string): string[] {
	const trimmed = query.trim();
	const keys: string[] = [];
	const push = (raw: string) => {
		const cleaned = raw.replace(/^@+/, "").split("(")[0].trim().toLowerCase();
		if (cleaned.length >= 2 && cleaned.length <= 120 && !keys.includes(cleaned)) {
			keys.push(cleaned);
		}
	};
	push(trimmed);
	const tokens = trimmed.match(/@?[A-Za-z_][A-Za-z0-9_.()]*/g) ?? [];
	for (const token of tokens) {
		if (keys.length >= 5) break;
		const head = token.replace(/^@+/, "").split("(")[0];
		const parts = head.split(".").filter(Boolean);
		const target = parts.length > 1 ? parts[parts.length - 1] : head;
		const isTechnical =
			token.startsWith("@") ||
			token.includes("(") ||
			/[a-z][A-Z]/.test(target) ||
			/[A-Z]{2,}[a-z]/.test(target) ||
			target.includes("_");
		if (isTechnical && target.length >= 4) {
			push(target);
		}
	}
	return keys;
}

// DocC indexes nested types by their full name. Prefer explicit paths to
// adjacent type names, with a separate budget from standalone symbols.
export function qualifiedTypeNames(query: string): string[] {
	const keys = new Set<string>();
	const add = (name: string) => {
		if (name.length <= 120 && keys.size < 4) keys.add(name.toLowerCase());
	};
	for (const [name] of query.matchAll(/\b[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+\b/g)) {
		const parts = name.split(".");
		add(name);
		if (parts.length > 2) {
			// A framework prefix or a trailing method may not be part of the title.
			add(parts.slice(1).join("."));
			add(parts.slice(0, -1).join("."));
		}
		if (keys.size === 4) break;
	}
	let previous = "";
	let end = 0;
	for (const token of query.matchAll(/\b[A-Z]\w+\b/g)) {
		if (keys.size === 4) break;
		if (previous && /^\s+$/.test(query.slice(end, token.index))) {
			add(`${previous}.${token[0]}`);
		}
		previous = token[0];
		end = token.index + previous.length;
	}
	return [...keys];
}

// An aborted read must not rebuild the pool or cancel other tools in the
// same MCP batch. The request owner closes the pool once all tools settle.
async function waitForRead<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return pending;
	const stopped = Promise.withResolvers<never>();
	const abort = () => stopped.reject(signal.reason);
	if (signal.aborted) abort();
	else signal.addEventListener("abort", abort, { once: true });
	try {
		return await Promise.race([pending, stopped.promise]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

/**
 * Build a sanitized PostgreSQL `to_tsquery('simple', ...)` OR expression for long
 * multi-word queries (>= 4 words) so strict AND misses still retrieve top candidates.
 */
export function buildRelaxedTsQuery(query: string): string | null {
	const rawTokens = query.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
	const unique: string[] = [];
	for (const token of rawTokens) {
		if (token.length < 3 || KEYWORD_STOPWORDS.has(token)) continue;
		if (!unique.includes(token)) unique.push(token);
	}
	if (unique.length < 4) return null;
	// Prefer longer, more specific API identifiers over generic short words.
	const ranked = [...unique].sort((a, b) => b.length - a.length).slice(0, 6);
	return ranked.join(" | ");
}

export class DatabaseService {
	private sql: ReturnType<typeof postgres>;
	private reconnecting: Promise<ReturnType<typeof postgres>> | null = null;
	constructor(private config: AppConfig) {
		this.sql = this.createClient();
	}

	private createClient(): ReturnType<typeof postgres> {
		if (this.config.HYPERDRIVE_CONNECTION_STRING) {
			return postgres(this.config.HYPERDRIVE_CONNECTION_STRING, {
				max: 2,
				idle_timeout: 30,
				connect_timeout: 5,
				prepare: false,
				fetch_types: false,
				transform: {
					undefined: null,
				},
			});
		}
		return postgres({
			host: this.config.RAG_DB_HOST,
			port: this.config.RAG_DB_PORT,
			database: this.config.RAG_DB_DATABASE,
			username: this.config.RAG_DB_USER,
			password: this.config.RAG_DB_PASSWORD,
			ssl: this.config.RAG_DB_SSLMODE !== "disable",
			max: 2,
			idle_timeout: 30,
			connect_timeout: 5,
			max_lifetime: 60 * 30,
			prepare: false,
			fetch_types: false,
			connection: {
				application_name: "apple-rag-mcp",
				statement_timeout: 15_000,
			},
			transform: {
				undefined: null,
			},
		});
	}

	private async rebuildClient(
		failed: ReturnType<typeof postgres>,
	): Promise<ReturnType<typeof postgres>> {
		if (this.sql !== failed) return this.sql;
		if (!this.reconnecting) {
			this.reconnecting = (async () => {
				await failed.end({ timeout: 0 }).catch(() => {});
				const next = this.createClient();
				this.sql = next;
				return next;
			})().finally(() => {
				this.reconnecting = null;
			});
		}
		return this.reconnecting;
	}

	private async withReconnect<T>(
		operation: (sql: ReturnType<typeof postgres>) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		let current = this.sql;
		for (let attempt = 1; attempt <= 3; attempt++) {
			try {
				signal?.throwIfAborted();
				return await waitForRead(operation(current), signal);
			} catch (error) {
				signal?.throwIfAborted();
				if (!isTransientPostgresConnectionError(error)) throw error;
				// Hard connect timeouts already waited 5s; allow 1 fast retry (~10.3s total) instead of hanging 20s+.
				const maxAttempts = isConnectTimeoutError(error) ? 2 : 3;
				if (attempt >= maxAttempts) throw error;

				const delayMs = attempt === 1 ? 200 : 600;
				logger.warn(
					`PostgreSQL connection error (attempt ${attempt}/${maxAttempts}), rebuilding pool in ${delayMs}ms: ${String(error)}`,
				);
				await waitForRead(new Promise((resolve) => setTimeout(resolve, delayMs)), signal);
				current = await this.rebuildClient(current);
			}
		}
		throw new Error("PostgreSQL reconnect loop exited unexpectedly");
	}

	/**
	 * Semantic search using vector similarity
	 */
	async semanticSearch(
		queryEmbedding: number[],
		options: SearchOptions = {},
	): Promise<SearchResult[]> {
		const { resultCount = 5 } = options;
		// halfvec is IEEE 754 float16 (~3.3 decimal digits); 6 significant digits preserves
		// precision while cutting the wire payload by ~50% (53 KB -> 26 KB).
		const vectorLiteral = `[${queryEmbedding.map((v) => Number(v.toPrecision(6))).join(",")}]`;

		try {
			const results = await this.withReconnect(
				(sql) => sql`
	        SELECT id, url, title, content, chunk_index, total_chunks
	        FROM chunks
	        WHERE embedding IS NOT NULL
	        AND url <> ALL(ARRAY(SELECT url FROM resolved_doc_redirects))
	        ORDER BY embedding <=> ${vectorLiteral}::halfvec
	        LIMIT ${resultCount}
	      `,
				options.signal,
			);

			return results.map((row) => ({
				id: row.id as string,
				url: row.url as string,
				title: row.title as string | null,
				content: row.content as string,
				contentLength: (row.content as string).length,
				chunk_index: row.chunk_index as number,
				total_chunks: row.total_chunks as number,
			}));
		} catch (error) {
			options.signal?.throwIfAborted();
			logger.warn(
				`Database semantic search failed (operation: semantic_search, embeddingDimensions: ${queryEmbedding.length}, resultCount: ${resultCount}): ${String(error)}`,
			);
			throw new Error(`Vector search failed: ${error}`, { cause: error });
		}
	}

	/**
	 * Keyword search optimized for Apple Developer Documentation
	 * Uses PostgreSQL 'simple' configuration for precise matching of technical terms,
	 * API names, and special symbols (@State, SecItemAdd, etc.)
	 */
	async keywordSearch(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
		const { resultCount = 5 } = options;
		const qualified = qualifiedTypeNames(query);
		const symbolKeys = [...new Set([...qualified, ...extractSymbolCandidates(query)])];
		const relaxedTsQuery = buildRelaxedTsQuery(query);
		const candidateLimit = Math.max(64, resultCount * 8);

		try {
			const results = await this.withReconnect((sql) => {
				// Match the expression in idx_chunks_symbol exactly. JSON arrays also work
				// through Hyperdrive with type discovery disabled.
				const symbol = sql`lower(split_part(regexp_replace(split_part(title, chr(10), 1), '^[^:]+: ', ''), '(', 1))`;
				const matches = (keys: string[]) =>
					keys.length <= 1
						? sql`${symbol} = ${keys[0] ?? ""}`
						: sql`${symbol} = ANY(ARRAY(SELECT jsonb_array_elements_text(${sql.json(keys)})))`;
				const priority = qualified.length
					? sql`CASE WHEN ${matches(qualified)} THEN 3 ELSE 2 END`
					: sql`2`;
				const strict = sql`plainto_tsquery('simple', ${query})`;
				const relaxed = relaxedTsQuery
					? sql`to_tsquery('simple', ${relaxedTsQuery})`
					: sql`NULL::tsquery`;
				return sql`
					WITH retired AS MATERIALIZED (SELECT url FROM resolved_doc_redirects),
					exact AS MATERIALIZED (
						SELECT id, url, title, content, chunk_index, total_chunks, ${priority} AS tier
						FROM chunks
						WHERE chunk_index = 0 AND title IS NOT NULL AND ${matches(symbolKeys)}
							AND url NOT IN (SELECT url FROM retired)
						ORDER BY tier DESC, length(url), url, id LIMIT ${resultCount}
					), candidates AS MATERIALIZED (
						SELECT id, url, title, content, chunk_index, total_chunks FROM chunks
						WHERE to_tsvector('simple', COALESCE(title, '') || ' ' || content) @@ ${strict}
							AND url NOT IN (SELECT url FROM retired)
							AND (SELECT count(*) FROM exact) < ${resultCount}
						LIMIT ${candidateLimit}
					), relaxed AS MATERIALIZED (
						SELECT id, url, title, content, chunk_index, total_chunks FROM chunks
						WHERE to_tsvector('simple', COALESCE(title, '') || ' ' || content) @@ ${relaxed}
							AND url NOT IN (SELECT url FROM retired)
							AND (SELECT count(*) FROM exact) + (SELECT count(*) FROM candidates c
								WHERE NOT EXISTS (SELECT FROM exact e WHERE e.id = c.id)) < ${resultCount}
						LIMIT ${candidateLimit}
					), ranked AS (
						SELECT exact.*, 0::real AS score FROM exact
						UNION ALL
						SELECT c.*, 1, ts_rank_cd(to_tsvector('simple', COALESCE(c.title, '') || ' ' || c.content), ${strict})
						FROM candidates c WHERE NOT EXISTS (SELECT FROM exact WHERE exact.id = c.id)
						UNION ALL
						SELECT r.*, 0, ts_rank_cd(to_tsvector('simple', COALESCE(r.title, '') || ' ' || r.content), ${relaxed})
						FROM relaxed r WHERE NOT EXISTS (SELECT FROM exact WHERE exact.id = r.id)
							AND NOT EXISTS (SELECT FROM candidates WHERE candidates.id = r.id)
					)
					SELECT id, url, title, content, chunk_index, total_chunks FROM ranked
					ORDER BY tier DESC, score DESC, length(url), url, chunk_index, id LIMIT ${resultCount}
				`;
			}, options.signal);

			return results.map((row) => ({
				id: row.id as string,
				url: row.url as string,
				title: row.title as string | null,
				content: row.content as string,
				contentLength: (row.content as string).length,
				chunk_index: row.chunk_index as number,
				total_chunks: row.total_chunks as number,
			}));
		} catch (error) {
			options.signal?.throwIfAborted();
			logger.warn(
				`Database keyword search failed (operation: keyword_search, query: ${query.substring(0, 50)}, resultCount: ${resultCount}): ${String(error)}`,
			);
			throw new Error(`Keyword search failed: ${error}`, { cause: error });
		}
	}

	/**
	 * Normalize URL for flexible matching
	 */
	private normalizeUrl(url: string): string {
		// Remove trailing slash
		let normalized = url.replace(/\/$/, "");

		// Ensure https:// prefix
		if (!normalized.startsWith("http://") && !normalized.startsWith("https://")) {
			normalized = `https://${normalized}`;
		}

		// Convert http:// to https://
		if (normalized.startsWith("http://")) {
			normalized = normalized.replace("http://", "https://");
		}

		return normalized;
	}

	/**
	 * Get page content by URL from pages table with flexible matching
	 */
	async getPageByUrl(url: string): Promise<{
		id: string;
		url: string;
		title: string | null;
		content: string;
	} | null> {
		const normalizedUrl = this.normalizeUrl(url);
		const alternativeUrl = `${normalizedUrl}/`;
		const doc = !normalizedUrl.includes("?") && isDocCPage(new URL(normalizedUrl));

		try {
			const results = await this.withReconnect(
				(sql) => sql`
	        SELECT id, url, title, content
	        FROM pages
	        WHERE url = (
					SELECT coalesce((SELECT canonical_url FROM resolved_doc_redirects d WHERE d.url=p.url),p.url)
					FROM pages p WHERE ${
						doc
							? sql`url LIKE 'https://developer.apple.com/%' AND lower(url) IN (${normalizedUrl.toLowerCase()}, ${alternativeUrl.toLowerCase()})`
							: sql`url IN (${normalizedUrl}, ${alternativeUrl})`
					}
	        ORDER BY length(url)
	        LIMIT 1)
	      `,
			);

			if (results.length === 0) {
				return null;
			}

			const row = results[0];
			return {
				id: row.id as string,
				url: row.url as string,
				title: row.title as string | null,
				content: row.content as string,
			};
		} catch (error) {
			logger.error("Database page lookup failed");
			throw new Error("Page lookup failed", { cause: error });
		}
	}

	/**
	 * Fast (<10ms) lookup of closest indexed Apple documentation URLs when a caller
	 * hits a 404 (e.g., hallucinated framework prefix or Obj-C vs Swift signature mismatch).
	 */
	async suggestAppleDocUrls(url: string, limit = 3): Promise<string[]> {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			return [];
		}
		if (
			parsed.hostname !== "developer.apple.com" ||
			!/^\/documentation\/.+/i.test(parsed.pathname)
		) {
			return [];
		}
		const segments = parsed.pathname
			.toLowerCase()
			.split("/")
			.filter(Boolean)
			.slice(1)
			.map((s) => {
				try {
					return decodeURIComponent(s);
				} catch {
					return s;
				}
			});
		if (!segments.length) return [];

		const framework = segments[0];
		const parent = segments.length >= 3 ? segments[segments.length - 2] : "";
		const leafRaw = segments[segments.length - 1];
		const leafClean = leafRaw
			.replace(/-swift\.[a-z.]+$/i, "")
			.replace(/\([^)]*\)/g, "")
			.replace(/:.*$/, "")
			.trim();
		const symbolKeys: string[] = [];
		for (const candidate of [leafClean, parent]) {
			if (candidate && candidate.length >= 3 && !symbolKeys.includes(candidate)) {
				symbolKeys.push(candidate);
			}
		}

		const suggestions: string[] = [];
		try {
			if (symbolKeys.length > 0) {
				const hintToken = parent || framework;
				const rows = await this.withReconnect((sql) => {
					const filter =
						symbolKeys.length === 1
							? sql`lower(split_part(regexp_replace(split_part(title, chr(10), 1), '^[^:]+: ', ''), '(', 1)) = ${symbolKeys[0]}`
							: sql`lower(split_part(regexp_replace(split_part(title, chr(10), 1), '^[^:]+: ', ''), '(', 1)) = ANY(ARRAY(SELECT jsonb_array_elements_text(${sql.json(symbolKeys)})))`;
					return sql<{ url: string }[]>`
            SELECT url FROM (
              SELECT url,
                CASE WHEN ${hintToken} <> '' AND lower(url) LIKE ${`%/${hintToken}%`} THEN 0
                     WHEN lower(url) LIKE ${`https://developer.apple.com/documentation/${framework}/%`} THEN 1
                     ELSE 2 END AS prio,
                length(url) AS ulen
              FROM chunks
              WHERE chunk_index = 0 AND title IS NOT NULL AND ${filter}
                AND url NOT IN (SELECT url FROM resolved_doc_redirects)
              ORDER BY prio, ulen, url
              LIMIT ${limit * 4}
            ) s
          `;
				});
				for (const row of rows) {
					if (!suggestions.includes(row.url)) suggestions.push(row.url);
					if (suggestions.length >= limit) return suggestions;
				}
			}

			// Fallback for article slugs (e.g. "confirming-the-user-s-physical-location")
			const words = leafClean
				.split(/[^a-z0-9]+/)
				.filter((w) => w.length >= 3 && !KEYWORD_STOPWORDS.has(w))
				.slice(0, 5);
			if (words.length >= 2) {
				const ftsQuery = `${framework} ${words.join(" ")}`.trim();
				const rows = await this.withReconnect(
					(sql) => sql<{ url: string }[]>`
            SELECT url FROM chunks
            WHERE chunk_index = 0
              AND to_tsvector('simple', COALESCE(title, '') || ' ' || content) @@ plainto_tsquery('simple', ${ftsQuery})
              AND url LIKE 'https://developer.apple.com/documentation/%'
              AND url NOT IN (SELECT url FROM resolved_doc_redirects)
            ORDER BY CASE WHEN lower(url) LIKE ${`https://developer.apple.com/documentation/${framework}/%`} THEN 0 ELSE 1 END, length(url)
            LIMIT ${limit * 3}
          `,
				);
				for (const row of rows) {
					if (!suggestions.includes(row.url)) suggestions.push(row.url);
					if (suggestions.length >= limit) return suggestions;
				}
			}
		} catch {
			// Best-effort hint only — never mask the original 404.
		}
		return suggestions;
	}

	async browse(input: BrowseInput, signal: AbortSignal) {
		const createReader = (tx: postgres.Sql) => ({
			pages: async (urls: string[], offset: number, limit: number) => {
				if (urls.length === 0) return [];
				const filter =
					urls.length === 1
						? tx`n.url = ${urls[0]}`
						: tx`n.url = ANY(ARRAY(SELECT jsonb_array_elements_text(${tx.json(urls)})))`;
				return tx<CatalogPage[]>`
 SELECT n.url, n.readable, n.child_count AS count, n.digest, n.directory,
   COALESCE((
     SELECT jsonb_agg(jsonb_build_object('url', t.url, 'count', t.child_count, 'readable', t.readable) ORDER BY s.ord)
     FROM unnest(n.members[${offset + 1}:${offset + limit}]) WITH ORDINALITY s(url, ord)
     JOIN catalog_nodes t ON t.url = s.url
   ), '[]'::jsonb) AS members
 FROM catalog_nodes n WHERE ${filter}
 `;
			},
			sections: async (url: string, fragment: string) => tx<{ url: string; total: number }[]>`
 SELECT s.url, count(*) OVER()::integer AS total FROM catalog_nodes n
 CROSS JOIN LATERAL unnest(n.members) WITH ORDINALITY s(url,ord)
 WHERE n.url = ${url} AND strpos(s.url, '#') > 0
   AND strpos(lower(split_part(s.url, '#', 2)), lower(${encodeURIComponent(fragment)})) > 0
 ORDER BY ord LIMIT 10
 `,
			alias: async (url: string) => {
				const [alias] = await tx<{ canonical_url: string }[]>`
 SELECT a.canonical_url FROM (
   SELECT canonical_url,0 priority FROM resolved_doc_redirects WHERE url=${url}
   UNION ALL
   SELECT canonical_url,1 priority FROM web_page_aliases WHERE url=${url} AND expires_at>now()
 ) a JOIN catalog_nodes n ON n.url=a.canonical_url ORDER BY priority LIMIT 1`;
				return alias?.canonical_url ?? null;
			},
		});

		return this.withReconnect((sql) => {
			// Single-level lookups do not need a multi-query REPEATABLE READ snapshot transaction,
			// avoiding 3 extra network round trips (BEGIN + SET LOCAL + COMMIT).
			if (input.depth <= 1) {
				return browseCatalog(createReader(sql), input, signal);
			}
			return sql.begin("isolation level repeatable read read only", async (tx) => {
				// Pipeline SET LOCAL with the first catalog query on the same connection to save 1 RTT.
				const [, listing] = await Promise.all([
					tx`SET LOCAL statement_timeout='5s'`,
					browseCatalog(createReader(tx as unknown as postgres.Sql), input, signal),
				]);
				return listing;
			});
		});
	}
	async close(): Promise<void> {
		await this.sql.end({ timeout: 0 }).catch(() => {});
	}

	async getCachedPage(url: string): Promise<StoredWebPage | null> {
		const rows = await this.withReconnect(
			(sql) => sql`
			SELECT result FROM web_page_cache
			WHERE url = COALESCE((SELECT canonical_url FROM web_page_aliases
				WHERE url = ${url} AND expires_at > now()), ${url}) AND expires_at > now()
		`,
		);
		return (rows[0]?.result as StoredWebPage | undefined) ?? null;
	}

	async cachePage(requestedUrl: string, page: StoredWebPage): Promise<void> {
		await this.withReconnect((sql) =>
			sql.begin(async (tx) => {
				await tx`SET LOCAL lock_timeout = '2s'`;
				await tx`SELECT pg_advisory_xact_lock(782641)`;
				// Official Apple pages (Help, Guidelines, Support, Forums, PDFs) rarely change;
				// cache all successful Apple reads for 7 days while keeping third-party pages at 24h and errors at 5m.
				const ttl = page.status !== 200 ? 300 : page.source === "apple" ? 604_800 : 86_400;
				await tx`DELETE FROM web_page_cache WHERE expires_at <= now()`;
				await tx`DELETE FROM web_page_aliases WHERE expires_at <= now()`;
				await tx`INSERT INTO web_page_cache (url, result, expires_at, fetched_at)
				VALUES (${page.url}, ${tx.json({ ...page })}, now() + ${ttl} * interval '1 second', now())
				ON CONFLICT (url) DO UPDATE SET result = EXCLUDED.result,
					expires_at = EXCLUDED.expires_at, fetched_at = EXCLUDED.fetched_at`;
				if (requestedUrl !== page.url) {
					await tx`INSERT INTO web_page_aliases (url, canonical_url, expires_at)
					VALUES (${requestedUrl}, ${page.url}, now() + ${ttl} * interval '1 second')
					ON CONFLICT (url) DO UPDATE SET canonical_url = EXCLUDED.canonical_url,
						expires_at = EXCLUDED.expires_at`;
				}
				await tx`DELETE FROM web_page_cache WHERE url IN
				(SELECT url FROM web_page_cache ORDER BY fetched_at DESC, url OFFSET 500)`;
				await tx`DELETE FROM web_page_aliases WHERE url IN
				(SELECT url FROM web_page_aliases ORDER BY expires_at DESC, url OFFSET 1000)`;
			}),
		);
	}

	async reserveWebFetch(limit: number): Promise<boolean> {
		// Reservations are not replayed after connection errors: an uncertain charge stays consumed.
		const rows = await this.sql`INSERT INTO web_fetch_budget (day, attempts)
			SELECT (now() AT TIME ZONE 'UTC')::date, 1 WHERE ${limit} > 0
			ON CONFLICT (day) DO UPDATE SET attempts = web_fetch_budget.attempts + 1
			WHERE web_fetch_budget.attempts < ${limit} RETURNING attempts`;
		await this.sql`DELETE FROM web_fetch_budget WHERE day < (now() AT TIME ZONE 'UTC')::date - 7`;
		return rows.length > 0;
	}

	async enqueuePage(url: string): Promise<void> {
		await this.withReconnect(
			(sql) => sql`
			INSERT INTO pages (url,collect_count,next_check_at) VALUES (${url},0,now())
 ON CONFLICT (lower(url)) WHERE url LIKE 'https://developer.apple.com/%'
 DO UPDATE SET next_check_at=now()
 WHERE coalesce(pages.content,'')='' AND (pages.next_check_at IS NULL OR (
  pages.check_error IS NOT NULL AND pages.last_attempt_at<now()-interval '20 minutes' AND pages.next_check_at>now()
 ))
		`,
		);
	}
}
