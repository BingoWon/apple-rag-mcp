import type { EmbeddingConfig } from "../services/embedding";
import type { ModelUsageRecorder } from "../services/model-usage.js";
import { AppleAPIClient } from "./AppleAPIClient.js";
import { chunkText } from "./Chunker.js";
import { ContentProcessor } from "./ContentProcessor.js";
import { createRemovedDocChange, detectDocumentChange, parseRawJson } from "./change-detector.js";
import { classifyFailure, type Observation } from "./collection-batch";
import { docLayout } from "./doc-layout";
import { createEmbeddings } from "./EmbeddingProvider.js";
import type { SubtitleProgress } from "./hls-subtitles";
import type { PostgreSQLManager } from "./PostgreSQLManager.js";
import type { BatchConfig, BatchResult, DatabaseRecord, DocumentContent } from "./types/index.js";
import { BatchErrorHandler } from "./utils/batch-error-handler.js";
import { logger } from "./utils/logger.js";
import { notifyStats } from "./utils/telegram-notifier.js";

function parseHttpDate(value: string | null | undefined): Date | null {
	if (!value) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? new Date(ms) : null;
}

class AppleDocCollector {
	private readonly apiClient = new AppleAPIClient();
	private readonly contentProcessor = new ContentProcessor();
	constructor(
		private readonly dbManager: PostgreSQLManager,
		private readonly embeddingConfig: EmbeddingConfig,
		private readonly config: BatchConfig,
		private readonly recordUsage?: ModelUsageRecorder,
	) {}

	/**
	 * Discover and sync all video URLs to database
	 * Returns count of newly inserted video URLs
	 */
	async discoverVideos(): Promise<number> {
		let videoUrls: string[];
		try {
			videoUrls = await this.apiClient.discoverVideoUrls();
		} catch (error) {
			throw new Error(
				`Apple video index fetch failed: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}

		let inserted: number;
		try {
			inserted = await this.dbManager.batchInsertUrls(videoUrls);
		} catch (error) {
			throw new Error(
				`PostgreSQL video URL sync failed: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}

		if (inserted > 0) {
			logger.info(`🎬 Video discovery: ${inserted} new videos added`);
		}

		return inserted;
	}

	async execute(ids?: string[]) {
		const records = await this.dbManager
			.getBatchRecords(this.config.batchSize, ids)
			.catch((error) => {
				throw new Error(
					`PostgreSQL batch claim failed: ${error instanceof Error ? error.message : error}`,
					{ cause: error },
				);
			});
		if (ids && records.length !== ids.length) throw Error("Some recovery pages no longer exist");
		return this.runBatch(records, "sweep", Boolean(ids));
	}

	async executeRadar(batchSize = 40) {
		const records = await this.dbManager.getRadarBatchRecords(batchSize);
		if (!records.length) {
			return {
				claimed: 0,
				notModified: 0,
				updated: 0,
				unchanged: 0,
				failed: 0,
				deleted: 0,
				stale: 0,
				totalChunks: 0,
				eventsRecorded: 0,
			};
		}
		return this.runBatch(records, "radar", false);
	}

	private async runBatch(
		records: DatabaseRecord[],
		sweepSource: "radar" | "sweep",
		isTargetedRecovery: boolean,
	) {
		const startedAt = new Date();
		const etags = new Map<string, string | null>();
		if (!this.config.forceUpdateAll && !isTargetedRecovery) {
			for (const r of records) {
				if (r.http_etag && r.content?.trim()) {
					etags.set(r.url, r.http_etag);
				}
			}
		}

		const [videos, docs] = await Promise.all([
			this.apiClient.fetchVideos(records.filter((r) => AppleAPIClient.isVideoUrl(r.url))),
			this.apiClient.fetchDocuments(
				records.filter((r) => !AppleAPIClient.isVideoUrl(r.url)).map((r) => r.url),
				undefined,
				etags,
			),
		]);

		const notModifiedUrls = new Set(docs.filter((r) => r.notModified).map((r) => r.url));
		const byUrl = new Map(docs.map((r) => [r.url, r]));
		const parsed = await this.contentProcessor.processDocuments(docs.filter((r) => r.data));
		const results = new Map<string, BatchResult<DocumentContent>>();
		for (const r of docs)
			if (r.html) results.set(r.url, { url: r.url, data: { ...r.html, extractedUrls: [] } });
			else if (!r.data && !r.notModified && !r.redirectTo)
				results.set(r.url, { url: r.url, data: null, error: r.error || "Missing response" });
		for (const r of parsed) results.set(r.url, r);
		const pending = new Map<string, SubtitleProgress>();
		for (const r of videos) {
			if (r.data && "playlist" in r.data) pending.set(r.url, r.data);
			else results.set(r.url, { ...r, data: r.data ? { ...r.data, extractedUrls: [] } : null });
		}

		// Fetch previous source before accepting a summary in place of a full article.
		const previous = await this.dbManager.getRawDocuments(
			records.filter((r) => byUrl.get(r.url)?.data && (r.content || r.title)).map((r) => r.id),
		);
		const links = new Set<string>();
		const observations: Observation[] = [];
		const failures: { record: DatabaseRecord; error: string }[] = [];
		const pages = [];
		for (const record of records) {
			if (notModifiedUrls.has(record.url) || pending.has(record.url)) continue;
			const response = byUrl.get(record.url);
			if (response?.redirectTo) {
				links.add(response.redirectTo);
				observations.push({ kind: "redirect", record, target: response.redirectTo });
				continue;
			}
			const result = results.get(record.url);
			if (!result?.data || (record.content?.trim() && !result.data.content.trim())) {
				failures.push({ record, error: result?.error || "No usable replacement content" });
				continue;
			}
			const source = response?.data;
			if (source && record.content?.trim() && docLayout(source) === "overview") {
				const old = parseRawJson(previous.get(record.id));
				if (
					!old ||
					docLayout(old) !== "overview" ||
					(Array.isArray(old.topicSections) &&
						old.topicSections.length &&
						!source.topicSections?.length)
				) {
					failures.push({ record, error: "UNSUPPORTED_DOCUMENT:Incomplete replacement" });
					continue;
				}
			}
			const { title, content, extractedUrls } = result.data;
			for (const link of extractedUrls) links.add(link);
			pages.push({
				record,
				title,
				content,
				raw_json: source ? JSON.stringify(source) : null,
				http_etag: response?.etag ?? null,
				source_modified_at: parseHttpDate(response?.lastModified),
				chunks: chunkText(content, title),
			});
		}

		const newlyDiscovered = links.size
			? await this.dbManager.batchInsertUrls([...links]).catch((error) => {
					throw new Error(
						`PostgreSQL discovered URL sync failed: ${error instanceof Error ? error.message : error}`,
						{ cause: error },
					);
				})
			: 0;

		const sameBody = pages.filter(
			(p) =>
				!this.config.forceUpdateAll && p.record.title === p.title && p.record.content === p.content,
		);
		const layouts = new Map<
			string,
			Awaited<ReturnType<PostgreSQLManager["getChunkLayout"]>>[number][]
		>();
		if (sameBody.length)
			for (const row of await this.dbManager.getChunkLayout(sameBody.map((p) => p.record.url))) {
				const rows = layouts.get(row.url) ?? [];
				rows.push(row);
				layouts.set(row.url, rows);
			}
		const unchanged = new Set(
			sameBody.filter((p) => {
				const stored = layouts.get(p.record.url) ?? [];
				return (
					stored.length === p.chunks.length &&
					stored.every((v, i) => {
						const c = p.chunks[i]!;
						return (
							v.indexed &&
							v.chunk_index === i &&
							v.total_chunks === c.total_chunks &&
							v.title === c.title &&
							v.content === c.content
						);
					})
				);
			}),
		);

		const toIndex = pages.filter((p) => !unchanged.has(p));
		const { vectors, error: embeddingFailure } = await createEmbeddings(
			toIndex.flatMap((p) =>
				p.chunks.map((c) => (c.title ? c.title + "\n\n" + c.content : c.content)),
			),
			this.embeddingConfig,
			this.recordUsage,
		);
		let position = 0;
		for (const record of records) {
			const progress = pending.get(record.url);
			if (progress) observations.push({ record, kind: "subtitles", progress });
			else if (notModifiedUrls.has(record.url)) observations.push({ record, kind: "not_modified" });
		}
		for (const p of pages) {
			const { record } = p;
			if (!unchanged.has(p) && p.chunks.length && position + p.chunks.length > vectors.length) {
				if (!embeddingFailure) throw Error("Incomplete embedding set");
				observations.push({ record, kind: "failed", failure: "embedding" });
				position += p.chunks.length;
				continue;
			}
			const event = this.config.forceUpdateAll
				? null
				: detectDocumentChange({
						url: record.url,
						oldTitle: record.title,
						oldContent: record.content ?? "",
						oldRawJson: previous.get(record.id),
						newTitle: p.title,
						newContent: p.content,
						newRawJson: p.raw_json,
						sweepSource,
						sourceModifiedAt: p.source_modified_at,
					});
			observations.push({
				kind: "document",
				record,
				title: p.title,
				content: p.content,
				raw: p.raw_json,
				etag: p.http_etag,
				modified: p.source_modified_at,
				event,
				chunks: unchanged.has(p)
					? null
					: p.chunks.map((c) => ({ ...c, embedding: vectors[position++]! })),
			});
		}
		for (const { record, error } of failures) {
			if (!isTargetedRecovery && BatchErrorHandler.isPermanentError(error)) {
				const event =
					!this.config.forceUpdateAll && record.content?.trim()
						? createRemovedDocChange({ url: record.url, title: record.title, sweepSource })
						: null;
				observations.push({ record, kind: "removed", event });
			} else {
				observations.push({ record, kind: "failed", failure: classifyFailure(error) });
			}
		}
		if (
			observations.length !== records.length ||
			(!embeddingFailure && position !== vectors.length)
		)
			throw Error("Incomplete collector batch");
		const { summary, changedUrls } = await this.dbManager.commitBatch({
			startedAt,
			source: sweepSource,
			discovered: newlyDiscovered,
			observations,
		});
		if (embeddingFailure)
			await logger.error(
				`Indexing deferred for incomplete documents. Embedding failed after ${vectors.length}/${position} chunks (${embeddingFailure.message}).`,
			);
		if (changedUrls.length && !this.config.forceUpdateAll) {
			await notifyStats(
				`Content updated (${sweepSource}): ${changedUrls.length} URLs\n${changedUrls.slice(0, 10).join("\n")}`,
			);
		}
		logger.info(`Collector batch (${sweepSource}): ${JSON.stringify(summary)}`);
		return summary;
	}
}

export { AppleDocCollector };
