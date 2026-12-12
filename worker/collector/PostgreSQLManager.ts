import type postgres from "postgres";

import { readCorpusStats } from "../shared/corpus-stats.js";
import {
	isPreExecutionConnectError,
	isTransientPostgresConnectionError,
	retryTransientPostgres,
} from "../shared/postgres-retry.js";
import { type CollectionBatch, saveObservations } from "./collection-batch";
import type { DatabaseRecord } from "./types/index.js";
import { logger } from "./utils/logger.js";

export const COLLECTOR_CONNECTION_PARAMETERS = {
	application_name: "apple-rag-collector",
	statement_timeout: 120_000,
	lock_timeout: 60_000,
	idle_in_transaction_session_timeout: 180_000,
	tcp_user_timeout: 60_000,
	client_connection_check_interval: 1_000,
} as const;

function shouldRetryUrlInsert(error: unknown): boolean {
	const code = error && typeof error === "object" && "code" in error ? error.code : null;
	return (
		isTransientPostgresConnectionError(error) ||
		code === "55P03" ||
		code === "40P01" ||
		(code === "57014" && error instanceof Error && error.message.includes("statement timeout"))
	);
}

class PostgreSQLManager {
	private static readonly URL_INSERT_BATCH_SIZE = 1000;
	private sql: postgres.Sql;

	constructor(private readonly createClient: () => postgres.Sql) {
		this.sql = createClient();
	}

	private async withRetry<T>(
		stage: string,
		operation: (sql: postgres.Sql) => Promise<T>,
		shouldRetry = isTransientPostgresConnectionError,
		retryOptions: { maxAttempts?: number; baseDelayMs?: number } = {},
	): Promise<T> {
		try {
			return await retryTransientPostgres(
				async () => {
					try {
						return await operation(this.sql);
					} catch (error) {
						if (isTransientPostgresConnectionError(error)) {
							// A failed transaction must finish on its old pool, never the retry's connection.
							await this.sql.end({ timeout: 0 }).catch(() => {});
							this.sql = this.createClient();
						}
						throw error;
					}
				},
				{
					maxAttempts: retryOptions.maxAttempts ?? 4,
					baseDelayMs: retryOptions.baseDelayMs ?? 500,
					shouldRetry,
					onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
						logger.warn(
							`PostgreSQL ${stage} failed; retrying ${attempt}/${maxAttempts} in ${delayMs}ms: ${error instanceof Error ? error.message : String(error)}`,
						);
					},
				},
			);
		} catch (error) {
			throw new Error(
				`PostgreSQL ${stage} failed: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
	}

	async verifyConnection(): Promise<void> {
		await this.withRetry(
			"connectivity check",
			async (sql) => {
				await sql`SELECT 1`;
			},
			isTransientPostgresConnectionError,
			{ maxAttempts: 4, baseDelayMs: 500 },
		);
	}

	async batchInsertUrls(urls: string[]): Promise<number> {
		if (urls.length === 0) return 0;

		let insertedCount = 0;
		const batchCount = Math.ceil(urls.length / PostgreSQLManager.URL_INSERT_BATCH_SIZE);

		for (let offset = 0; offset < urls.length; offset += PostgreSQLManager.URL_INSERT_BATCH_SIZE) {
			const batchNumber = Math.floor(offset / PostgreSQLManager.URL_INSERT_BATCH_SIZE) + 1;
			const urlBatch = urls.slice(offset, offset + PostgreSQLManager.URL_INSERT_BATCH_SIZE);

			insertedCount += await this.withRetry(
				`URL sync batch ${batchNumber}/${batchCount}`,
				async (sql) => {
					// Existing rows can be read without waiting on another collector's row locks.
					const result = await sql`
            INSERT INTO pages (url, collect_count)
            SELECT incoming.url, 0
            FROM unnest(${urlBatch}::text[]) WITH ORDINALITY AS incoming(url, position)
            WHERE NOT EXISTS (
              SELECT 1 FROM pages existing WHERE existing.url = incoming.url
            )
              AND (
                incoming.url NOT LIKE 'https://developer.apple.com/%'
                OR NOT EXISTS (
                  SELECT 1 FROM pages existing
                  WHERE existing.url LIKE 'https://developer.apple.com/%'
                    AND lower(existing.url) = lower(incoming.url)
                )
              )
            ORDER BY
              CASE WHEN incoming.url LIKE 'https://developer.apple.com/%'
                THEN lower(incoming.url) ELSE incoming.url END,
              incoming.position
            ON CONFLICT DO NOTHING
          `;
					return result.count;
				},
				shouldRetryUrlInsert,
			);
		}

		return insertedCount;
	}

	async getBatchRecords(batchSize: number, ids?: string[]): Promise<DatabaseRecord[]> {
		return this.withRetry(
			"batch claim",
			(sql) => {
				if (ids)
					return sql<DatabaseRecord[]>`
				WITH targets AS (SELECT id FROM pages WHERE id=ANY(${ids}::uuid[]) AND url LIKE 'https://developer.apple.com/%' ORDER BY id FOR UPDATE)
				UPDATE pages SET collect_count=collect_count+1,last_attempt_at=now(),next_check_at=now()+interval '20 minutes'
				WHERE id IN (SELECT id FROM targets)
				RETURNING id,url,title,content,http_etag,collect_count,check_failures,subtitle_progress,created_at,updated_at`;
				// Reserve up to a quarter of each sweep for rechecks. Either queue
				// can use remaining slots. Expired claims rejoin the due queue.
				return sql<DatabaseRecord[]>`
				WITH due AS MATERIALIZED (
					SELECT id, next_check_at FROM pages
					WHERE url LIKE 'https://developer.apple.com/%' AND radar_checked_at IS NULL
					  AND next_check_at <= now()
					ORDER BY next_check_at,id LIMIT ${batchSize} FOR UPDATE SKIP LOCKED
				), regular AS MATERIALIZED (
					SELECT id FROM pages
					WHERE url LIKE 'https://developer.apple.com/%' AND radar_checked_at IS NULL AND next_check_at IS NULL
					ORDER BY last_checked_at ASC NULLS FIRST,collect_count,
						CASE WHEN content IS NULL OR content='' THEN 0 ELSE 1 END,
						CASE WHEN title IS NULL OR title='' THEN 0 ELSE 1 END,url,id
					LIMIT ${batchSize}::int - least(${Math.ceil(batchSize / 4)}::int,(SELECT count(*) FROM due))
					FOR UPDATE SKIP LOCKED
				), targets AS (
					SELECT id FROM regular UNION ALL
					(SELECT id FROM due ORDER BY next_check_at,id LIMIT ${batchSize}::int - (SELECT count(*) FROM regular))
				)
				UPDATE pages SET collect_count=collect_count+1,last_attempt_at=now(),next_check_at=now()+interval '20 minutes'
				WHERE id IN (SELECT id FROM targets)
				RETURNING id,url,title,content,http_etag,collect_count,check_failures,subtitle_progress,created_at,updated_at`;
			},
			isPreExecutionConnectError,
		);
	}

	async getRadarBatchRecords(batchSize: number): Promise<DatabaseRecord[]> {
		return this.withRetry(
			"radar batch claim",
			(sql) =>
				sql<DatabaseRecord[]>`
        WITH radar_targets AS (
          SELECT id FROM pages
          WHERE (
            url ~ '^https://developer\\.apple\\.com/documentation/[^/]+$'
            OR url LIKE 'https://developer.apple.com/documentation/%-release-notes%'
            OR url LIKE 'https://developer.apple.com/documentation/updates%'
          )
            AND (radar_checked_at IS NULL OR radar_checked_at < now() - interval '45 minutes')
 AND (next_check_at IS NULL OR next_check_at<=now())
          ORDER BY radar_checked_at ASC NULLS FIRST, url ASC
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE pages
        SET collect_count = collect_count + 1,
            radar_checked_at = now(),last_attempt_at=now(),next_check_at=now()+interval '20 minutes'
        WHERE id IN (SELECT id FROM radar_targets)
        RETURNING id, url, title, content, http_etag, collect_count,check_failures,subtitle_progress, created_at, updated_at
      `,
			// Safe against double-claiming: only retry when TCP connect failed before PG saw the query.
			isPreExecutionConnectError,
		);
	}

	async getRawDocuments(ids: string[]): Promise<Map<string, unknown>> {
		if (!ids.length) return new Map();
		const rows = await this.withRetry(
			"read previous raw JSON",
			(sql) =>
				sql<{ id: string; raw_json: unknown }[]>`
				SELECT id, raw_json FROM pages WHERE id = ANY(${ids}::uuid[])
			`,
		);
		return new Map(rows.map((r) => [r.id, r.raw_json]));
	}

	// The batch receipt is committed alongside all pages, chunks and changes.
	// Retrying a transaction after a lost COMMIT reply returns its initial result.
	async commitBatch(batch: CollectionBatch) {
		const id = crypto.randomUUID();
		let receipt: Awaited<ReturnType<typeof saveObservations>> | undefined;
		return this.withRetry("collection commit", (sql) =>
			sql.begin(async (tx) => {
				const records =
					await tx`INSERT INTO collector_run_logs(batch_id,started_at,duration_ms,sweep_source)
			 VALUES(${id},${batch.startedAt},0,${batch.source}) ON CONFLICT(batch_id) DO NOTHING RETURNING id`;
				if (!records.length) {
					if (!receipt) throw Error("Missing batch receipt");
					return receipt;
				}
				receipt = await saveObservations(tx, batch);
				const s = receipt.summary;
				await tx`UPDATE collector_run_logs SET completed_at=clock_timestamp(),duration_ms=${Math.max(0, Date.now() - batch.startedAt.getTime())},
			 claimed=${s.claimed},not_modified=${s.notModified},updated=${s.updated},unchanged=${s.unchanged},added=${batch.discovered},
			 deleted=${s.deleted},failed=${s.failed},events_recorded=${s.eventsRecorded} WHERE batch_id=${id}`;
				return receipt;
			}),
		);
	}

	getStats() {
		return this.withRetry("statistics", readCorpusStats);
	}

	async getChunkLayout(urls: string[]) {
		return this.withRetry(
			"read chunk layout",
			(sql) => sql<
				{
					url: string;
					content: string;
					title: string | null;
					chunk_index: number;
					total_chunks: number;
					indexed: boolean;
				}[]
			>`
            SELECT url,content,title,chunk_index,total_chunks,embedding IS NOT NULL AS indexed
            FROM chunks WHERE url=ANY(${urls}) ORDER BY url,chunk_index`,
		);
	}

	async close(): Promise<void> {
		try {
			await this.sql.end({ timeout: 0 });
		} catch (error) {
			if (!isTransientPostgresConnectionError(error)) throw error;
		}
	}
}

export { PostgreSQLManager };
