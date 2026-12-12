import { readText } from "../shared/read-text.js";
import { normalizeAppleUrl } from "../shared/url-utils.js";
import {
	decodeHtmlEntities,
	extractHlsSourceUrl,
	extractHtmlTranscriptText,
	fetchHlsSubtitleText,
	HlsSubtitleUnavailableError,
	isSupportedVideoPageUrl,
	type SubtitleProgress,
} from "./hls-subtitles.js";
import type { AppleAPIResponse, BatchResult, DatabaseRecord, VideoContent } from "./types/index.js";
import { BatchErrorHandler } from "./utils/batch-error-handler.js";

type VideoRecord = Pick<DatabaseRecord, "url" | "subtitle_progress">;
type VideoResult = BatchResult<VideoContent | SubtitleProgress>;

class AppleAPIClient {
	private static readonly PERMANENT_ERROR_CODES = [404, 410];
	private static readonly PAGE_FETCH_TIMEOUT_MS = 30_000;
	private static readonly VIDEO_INDEX_TIMEOUT_MS = 30_000;
	private static readonly VIDEO_INDEX_MAX_ATTEMPTS = 2;
	private static readonly DEFAULT_HEADERS = {
		Accept: "application/json",
		"User-Agent":
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36 Edg/139.0.0.0",
		"Accept-Language": "en-US,en;q=0.9",
		"Cache-Control": "no-cache",
	};
	private static readonly API_ENDPOINTS = {
		docc: "https://www.swift.org/data/documentation",
		default: "https://developer.apple.com/tutorials/data",
	};
	private static readonly ALL_VIDEOS_URL = "https://developer.apple.com/videos/all-videos/";
	private static readonly VIDEO_URL_PREFIX = "https://developer.apple.com/videos/play/";

	static isVideoUrl(url: string): boolean {
		return url.startsWith(AppleAPIClient.VIDEO_URL_PREFIX);
	}

	/**
	 * Discover all video URLs from Apple Developer Videos
	 */
	async discoverVideoUrls(): Promise<string[]> {
		const html = await this.fetchVideoIndexHtml();
		const pattern = /href="(\/videos\/play\/[^"]+)"/g;
		const matches = html.matchAll(pattern);
		const urls = [...matches].map(
			(match) => `https://developer.apple.com${match[1]!.replace(/\/$/, "")}`,
		);

		return [...new Set(urls.filter(isSupportedVideoPageUrl))];
	}

	private async fetchVideoIndexHtml(): Promise<string> {
		let lastError: unknown;

		for (let attempt = 1; attempt <= AppleAPIClient.VIDEO_INDEX_MAX_ATTEMPTS; attempt++) {
			try {
				const response = await fetch(AppleAPIClient.ALL_VIDEOS_URL, {
					headers: {
						...AppleAPIClient.DEFAULT_HEADERS,
						Accept: "text/html",
					},
					signal: AbortSignal.timeout(AppleAPIClient.VIDEO_INDEX_TIMEOUT_MS),
				});

				if (!response.ok) {
					throw new Error(`HTTP ${response.status}`);
				}

				return await response.text();
			} catch (error) {
				lastError = error;
				if (attempt < AppleAPIClient.VIDEO_INDEX_MAX_ATTEMPTS) {
					await new Promise((resolve) => setTimeout(resolve, 500));
				}
			}
		}

		throw new Error(
			`Failed to fetch all-videos page after ${AppleAPIClient.VIDEO_INDEX_MAX_ATTEMPTS} attempts: ${
				lastError instanceof Error ? lastError.message : String(lastError)
			}`,
			{ cause: lastError },
		);
	}

	/**
	 * Fetch video transcripts
	 */
	async fetchVideos(records: readonly VideoRecord[]): Promise<VideoResult[]> {
		const results = new Array<VideoResult>(records.length);
		if (!records.length) return [];
		const segmentLimit = Math.min(180, Math.floor(360 / records.length));
		let nextIndex = 0;

		async function worker(client: AppleAPIClient): Promise<void> {
			while (nextIndex < records.length) {
				const index = nextIndex++;
				results[index] = await client.fetchSingleVideo(records[index]!, segmentLimit);
			}
		}

		await Promise.all(Array.from({ length: Math.min(2, records.length) }, () => worker(this)));
		return results;
	}

	private async fetchSingleVideo(
		{ url: videoUrl, subtitle_progress }: VideoRecord,
		segmentLimit: number,
	): Promise<VideoResult> {
		return BatchErrorHandler.safeExecute(videoUrl, async () => {
			const response = await fetch(videoUrl, {
				headers: {
					...AppleAPIClient.DEFAULT_HEADERS,
					Accept: "text/html",
				},
				signal: AbortSignal.timeout(AppleAPIClient.PAGE_FETCH_TIMEOUT_MS),
			});

			if (AppleAPIClient.PERMANENT_ERROR_CODES.includes(response.status)) {
				throw new Error(`PERMANENT_ERROR:${response.status}:${videoUrl}`);
			}

			if (!response.ok) {
				throw new Error(`HTTP ${response.status}: ${response.statusText}`);
			}

			const html = await response.text();

			// Extract title
			const titleMatch = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/);
			const title = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1]) : "";

			const htmlTranscript = extractHtmlTranscriptText(html);
			if (htmlTranscript) {
				return { title: title || null, content: htmlTranscript };
			}

			const hlsSourceUrl = extractHlsSourceUrl(html);
			if (hlsSourceUrl) {
				try {
					const hlsTranscript = await fetchHlsSubtitleText(hlsSourceUrl, {
						previous: subtitle_progress,
						segmentLimit,
					});
					if (typeof hlsTranscript !== "string") return hlsTranscript;
					return { title: title || null, content: hlsTranscript };
				} catch (error) {
					if (error instanceof HlsSubtitleUnavailableError) {
						throw new Error(`NO_SUBTITLES:${videoUrl}`);
					}
					throw error;
				}
			}

			throw new Error(`EMPTY_TRANSCRIPT:${videoUrl}`);
		});
	}

	async fetchDocuments(
		urls: string[],
		signal?: AbortSignal,
		etags?: ReadonlyMap<string, string | null>,
	): Promise<BatchResult<AppleAPIResponse>[]> {
		const results = new Array<BatchResult<AppleAPIResponse>>(urls.length);
		let nextIndex = 0;
		const concurrency = Math.min(6, urls.length);

		async function worker(client: AppleAPIClient): Promise<void> {
			while (nextIndex < urls.length) {
				const index = nextIndex++;
				const url = urls[index]!;
				results[index] = await client.fetchSingleDocument(url, signal, etags?.get(url));
			}
		}

		await Promise.all(Array.from({ length: concurrency }, () => worker(this)));
		return results;
	}

	private async fetchSingleDocument(
		documentUrl: string,
		signal?: AbortSignal,
		etag?: string | null,
	): Promise<BatchResult<AppleAPIResponse>> {
		try {
			const url = this.convertUrlToJsonApi(documentUrl);
			const headers: Record<string, string> = { ...AppleAPIClient.DEFAULT_HEADERS };
			if (etag) {
				headers["If-None-Match"] = etag;
			}
			const response = await fetch(url, {
				headers,
				signal: signal ?? AbortSignal.timeout(AppleAPIClient.PAGE_FETCH_TIMEOUT_MS),
				redirect: "manual",
			});

			if (response.status === 304) {
				await response.body?.cancel();
				return {
					url: documentUrl,
					data: null,
					notModified: true,
					etag: response.headers.get("etag") ?? etag ?? null,
					lastModified: response.headers.get("last-modified") ?? null,
				};
			}

			if (AppleAPIClient.PERMANENT_ERROR_CODES.includes(response.status)) {
				await response.body?.cancel();
				// A missing JSON representation is not proof that the original page was removed.
				const page = await fetch(documentUrl, {
					signal: signal ?? AbortSignal.timeout(AppleAPIClient.PAGE_FETCH_TIMEOUT_MS),
					redirect: "manual",
				});
				await page.body?.cancel();
				// Discover the canonical page under its own URL. A redirect must never
				// copy the new body into the old page or authorize removing it.
				const location = page.headers.get("location");
				if ((page.status === 301 || page.status === 308) && location) {
					const target = normalizeAppleUrl(new URL(location, documentUrl).href);
					if (target && target !== normalizeAppleUrl(documentUrl)) {
						return {
							url: documentUrl,
							data: null,
							redirectTo: target,
							error: "DOCUMENT_REDIRECTED",
						};
					}
				}
				if (!AppleAPIClient.PERMANENT_ERROR_CODES.includes(page.status)) {
					if (page.status >= 400) throw new Error(`HTTP ${page.status}: ${page.statusText}`);
					throw new Error(`DOCUMENT_JSON_UNAVAILABLE:${response.status}:${documentUrl}`);
				}
				throw new Error(`PERMANENT_ERROR:${response.status}:${documentUrl}`);
			}

			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(`HTTP ${response.status}: ${response.statusText}`);
			}

			const responseEtag = response.headers.get("etag");
			const lastModified = response.headers.get("last-modified");
			const data = JSON.parse(await readText(response)) as AppleAPIResponse;
			this.validateDocumentData(data);
			return {
				url: documentUrl,
				data,
				etag: responseEtag,
				lastModified,
			};
		} catch (error) {
			return {
				url: documentUrl,
				data: null,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	private convertUrlToJsonApi(url: string): string {
		try {
			const urlObj = new URL(url);
			const path = urlObj.pathname
				.replace(/\/$/, "")
				.replace(/^\/documentation\/docc(?=\/|$)/i, "/documentation/docc");

			// Special case for specific URL that needs swift.org endpoint
			if (
				url ===
				"https://developer.apple.com/documentation/xcode/formatting-your-documentation-content"
			) {
				// Convert to docc path for swift.org endpoint
				const doccPath = path.replace(/^\/documentation\/xcode/, "/docc");
				return `${AppleAPIClient.API_ENDPOINTS.docc}${doccPath}.json`;
			}

			if (path === "/documentation/docc" || path.startsWith("/documentation/docc/")) {
				const doccPath = path.replace(/^\/documentation/, "");
				return `${AppleAPIClient.API_ENDPOINTS.docc}${doccPath}.json${urlObj.search}`;
			}

			return `${AppleAPIClient.API_ENDPOINTS.default}${path}.json${urlObj.search}`;
		} catch (error) {
			throw new Error(`Invalid URL: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}

	private validateDocumentData(data: unknown): void {
		if (!data || typeof data !== "object") {
			throw new Error("Invalid response: not an object");
		}
		const record = data as AppleAPIResponse;
		if (!record.metadata || typeof record.metadata !== "object") {
			throw new Error("Invalid response: missing metadata field");
		}

		// A DocC framework or generated collection can consist entirely of topics.
		const sections = record.primaryContentSections ?? [];
		if (!Array.isArray(sections)) throw new Error("Invalid response: malformed sections");
		if (!sections.length) {
			if (
				(record.kind === "symbol" || record.kind === "article") &&
				record.identifier?.url?.startsWith("doc://") &&
				record.metadata.title?.trim() &&
				(record.topicSections?.length || record.abstract?.length)
			)
				return;
			throw new Error("UNSUPPORTED_DOCUMENT:No readable sections");
		}

		const hasSubstantialContent = sections.some((section) => {
			const kind = section.kind || section.type;

			// Exclude mentions-only sections
			if (kind === "mentions") return false;

			// Check content sections for non-link content
			if (kind === "content" && section.content) {
				return section.content.some(
					(item: unknown) => (item as Record<string, unknown>).type !== "links",
				);
			}

			// Other section types are considered substantial
			return true;
		});

		if (!hasSubstantialContent) {
			throw new Error("UNSUPPORTED_DOCUMENT:Only contains mentions or link lists");
		}
	}
}

export { AppleAPIClient };
