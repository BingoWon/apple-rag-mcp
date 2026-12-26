import { z } from "zod";
import type { ToolOutcome } from "../../shared/tool-outcomes.js";
import { AppleAPIClient } from "../collector/AppleAPIClient.js";
import { ContentProcessor } from "../collector/ContentProcessor.js";
import type { WaitUntilContext } from "../services/d1-utils.js";
import type { DatabaseService, PageResult } from "../services/types.js";
import {
	readEdgeJsonWithStale,
	type StaleCacheRead,
	writeEdgeJsonWithStale,
} from "../shared/edge-cache.js";
import { extractHtmlMarkdown } from "../shared/html-markdown.js";
import { logger } from "../shared/logger.js";
import {
	isFatalProviderStatus,
	isProviderCircuitOpen,
	loadOpenCircuits,
	tripProviderCircuit,
} from "../shared/provider-circuit.js";
import { readText } from "../shared/read-text.js";
import type { RequestTiming } from "../shared/timing.js";
import type { Env } from "../shared/types.js";
import { isDocCPage } from "../shared/url-utils.js";
import {
	assertPublicHost,
	canCacheUrl,
	isAppleUrl,
	publicUrl,
	UnsafeUrlError,
} from "../shared/web-url.js";

export interface StoredWebPage {
	url: string;
	title: string | null;
	content: string;
	source: "apple" | "third_party";
	provider: "index" | "apple_json" | "apple_http" | "firecrawl";
	status: number;
}

export interface ReadPage extends StoredWebPage {
	degradation?: "STALE_CACHE_FALLBACK" | "INDEX_UNAVAILABLE" | "UPSTREAM_FALLBACK";
	pageId: string | null;
	cacheHit: boolean;
}

export class PageReadError extends Error {
	constructor(
		readonly reason: string,
		message: string,
		readonly status = 502,
		readonly outcome: Extract<
			ToolOutcome,
			"invalid" | "limited" | "failed" | "no_content"
		> = "failed",
		readonly url?: string,
		readonly provider?: string,
		readonly upstreamStatus?: number,
		readonly cacheHit = false,
		readonly spentProviderBudget = false,
		readonly candidates?: string[],
	) {
		super(message);
	}
}

const firecrawlSchema = z.object({
	success: z.literal(true),
	data: z.object({
		markdown: z.string().max(200_000),
		metadata: z.object({
			title: z.string().optional(),
			statusCode: z.number().int(),
		}),
	}),
});

const INDEXED_PAGE_CACHE_TTL_SECONDS = 600;
const INDEXED_PAGE_STALE_TTL_SECONDS = 86_400;
const APPLE_FETCH_HEADERS = {
	"User-Agent": "Apple-RAG-MCP/1.0 (+https://apple-rag.com)",
	Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
	"Accept-Language": "en-US,en;q=0.9",
};

export function pageEdgeCacheKey(url: string): string {
	const trimmed = url.replace(/\/$/, "");
	try {
		return !trimmed.includes("?") && isDocCPage(new URL(trimmed)) ? trimmed.toLowerCase() : trimmed;
	} catch {
		return trimmed;
	}
}

export class PageReader {
	constructor(
		private readonly database: DatabaseService,
		private readonly env: Pick<Env, "FIRECRAWL_API_KEY" | "FIRECRAWL_DAILY_LIMIT"> &
			Partial<Pick<Env, "DB" | "TELEGRAM_ALERT_BOT_URL">>,
		private readonly ctx?: WaitUntilContext,
	) {}

	async getPage(
		input: string,
		signal: AbortSignal,
		timing?: RequestTiming,
		planType?: string,
		prefetchedCache?: Promise<StaleCacheRead<PageResult>>,
	): Promise<ReadPage> {
		let url: string;
		try {
			url = publicUrl(input);
		} catch {
			throw new PageReadError(
				"INVALID_URL",
				"Use a public HTTP(S) URL without credentials or a custom port.",
				400,
				"invalid",
			);
		}
		signal.throwIfAborted();
		const stored = await this.indexed(url, timing, prefetchedCache);
		signal.throwIfAborted();
		if (stored?.page?.content?.trim())
			return {
				...stored.page,
				source: isAppleUrl(stored.page.url) ? "apple" : "third_party",
				provider: "index",
				status: 200,
				pageId: stored.page.id,
				cacheHit: stored.cacheHit,
				...(stored.stale ? { degradation: "STALE_CACHE_FALLBACK" as const } : {}),
			};
		const indexAvailable = stored !== undefined;
		const cached =
			indexAvailable && canCacheUrl(url)
				? await this.database.getCachedPage(url).catch(() => {
						logger.warn("Could not read the webpage cache.");
						return null;
					})
				: null;
		signal.throwIfAborted();
		if (cached) {
			this.checkTarget(cached.status, cached.url, cached.provider, true);
			return { ...cached, pageId: null, cacheHit: true };
		}
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
		let page: StoredWebPage;
		try {
			page = isAppleUrl(url)
				? await this.readApple(url, deadline, indexAvailable, planType)
				: await this.readWeb(url, deadline, planType);
		} catch (error) {
			signal.throwIfAborted();
			if (indexAvailable && error instanceof PageReadError && error.reason === "PAGE_NOT_FOUND") {
				await this.cache(url, {
					url: error.url ?? url,
					title: null,
					content: "",
					source: isAppleUrl(error.url ?? url) ? "apple" : "third_party",
					provider: error.provider === "firecrawl" ? "firecrawl" : "apple_http",
					status: error.upstreamStatus ?? 404,
				});
			}
			if (deadline.aborted)
				throw new PageReadError(
					"FETCH_TIMEOUT",
					"The webpage could not be read within 30 seconds.",
					504,
				);
			if (error instanceof PageReadError) throw error;
			throw new PageReadError(
				"NETWORK_ERROR",
				"The webpage could not be retrieved. Please retry.",
				502,
				"failed",
				url,
			);
		}
		signal.throwIfAborted();
		if (indexAvailable) await this.cache(url, page);
		if (
			indexAvailable &&
			page.provider === "apple_json" &&
			canCacheUrl(page.url) &&
			new URL(page.url).hostname === "developer.apple.com"
		) {
			await this.database
				.enqueuePage(page.url)
				.catch(() => logger.warn("Could not schedule the official page for indexing."));
		}
		return {
			...page,
			pageId: null,
			cacheHit: false,
			...(!indexAvailable && isAppleUrl(url)
				? { degradation: "INDEX_UNAVAILABLE" as const }
				: page.source === "apple" && page.provider === "firecrawl"
					? { degradation: "UPSTREAM_FALLBACK" as const }
					: {}),
		};
	}

	private async indexed(
		url: string,
		timing?: RequestTiming,
		prefetchedCache?: Promise<StaleCacheRead<PageResult>>,
	): Promise<{ page: PageResult | null; cacheHit: boolean; stale?: boolean } | undefined> {
		const cacheKey = pageEdgeCacheKey(url);
		const cacheStart = Date.now();
		const cached = prefetchedCache
			? await prefetchedCache
			: await readEdgeJsonWithStale<PageResult>("page-v2", cacheKey);
		if (cached.state === "fresh" && cached.value?.content?.trim()) {
			timing?.add("cache", Date.now() - cacheStart, "page");
			return { page: cached.value, cacheHit: true };
		}
		const dbStart = Date.now();
		try {
			const stored = await this.database.getPageByUrl(url);
			timing?.add("db", Date.now() - dbStart);
			if (stored?.content?.trim()) {
				writeEdgeJsonWithStale(
					"page-v2",
					cacheKey,
					stored,
					INDEXED_PAGE_CACHE_TTL_SECONDS,
					INDEXED_PAGE_STALE_TTL_SECONDS,
					this.ctx,
				);
			}
			return { page: stored, cacheHit: false };
		} catch {
			timing?.add("db", Date.now() - dbStart, "err");
			if (cached.state === "stale" && cached.value?.content?.trim()) {
				logger.warn("Page index unavailable; serving stale edge cache.");
				timing?.add("cache", 0, "stale");
				return { page: cached.value, cacheHit: true };
			}
			logger.warn("Page index unavailable; trying live retrieval.");
			return undefined;
		}
	}

	private async cache(requestedUrl: string, page: StoredWebPage): Promise<void> {
		if (canCacheUrl(requestedUrl) && canCacheUrl(page.url)) {
			await this.database
				.cachePage(requestedUrl, page)
				.catch(() => logger.warn("Could not persist the webpage cache."));
		}
	}

	private async readApple(
		url: string,
		signal: AbortSignal,
		indexAvailable: boolean,
		planType?: string,
	): Promise<StoredWebPage> {
		let finalUrl = url;
		let finalResponse: Response | undefined;
		for (let hop = 0; ; hop++) {
			const response = await fetch(finalUrl, {
				redirect: "manual",
				signal,
				headers: APPLE_FETCH_HEADERS,
			});
			if ([301, 302, 303, 307, 308].includes(response.status)) {
				await response.body?.cancel();
				const location = response.headers.get("location");
				if (!location || hop >= 5)
					throw new PageReadError(
						"REDIRECT_FAILED",
						"The webpage has an invalid or excessive redirect chain.",
					);
				let target: string;
				try {
					target = publicUrl(new URL(location, finalUrl).toString());
				} catch {
					throw new PageReadError(
						"BLOCKED_REDIRECT",
						"The webpage redirects to an unsafe address.",
						400,
						"invalid",
					);
				}
				if (!isAppleUrl(target)) return this.readWeb(target, signal, planType);
				finalUrl = target;
				continue;
			}
			if (response.status === 404 || response.status === 410) {
				await response.body?.cancel();
				const candidates =
					indexAvailable && this.database.suggestAppleDocUrls
						? await this.database.suggestAppleDocUrls(finalUrl, 3).catch(() => [])
						: [];
				this.checkTarget(response.status, finalUrl, "apple_http", false, false, candidates);
			}
			if (!response.ok) {
				await response.body?.cancel();
				return this.readWeb(finalUrl, signal, planType);
			}
			finalResponse = response;
			break;
		}
		if (indexAvailable && finalUrl !== url) {
			const stored = await this.indexed(finalUrl);
			if (stored?.page?.content?.trim()) {
				await finalResponse?.body?.cancel();
				return { ...stored.page, source: "apple", provider: "index", status: 200 };
			}
		}
		if (isDocCPage(new URL(finalUrl))) {
			await finalResponse?.body?.cancel();
			const [raw] = await new AppleAPIClient().fetchDocuments([finalUrl], signal);
			signal.throwIfAborted();
			if (raw?.data) {
				const [processed] = await new ContentProcessor().processDocuments([raw]);
				if (processed?.data?.content.trim())
					return {
						url: finalUrl,
						title: processed.data.title,
						content: processed.data.content,
						source: "apple",
						provider: "apple_json",
						status: 200,
					};
			}
			return this.readWeb(finalUrl, signal, planType);
		}
		// Official non-DocC Apple pages (e.g. App Store Connect Help, App Store guidelines,
		// privacy details) serve full static HTML; extract directly before spending Firecrawl budget.
		if (finalResponse) {
			const contentType = finalResponse.headers.get("content-type") ?? "";
			if (!contentType || contentType.includes("text/html") || contentType.includes("xhtml")) {
				try {
					const html = await readText(finalResponse, 2_000_000);
					signal.throwIfAborted();
					const extracted = extractHtmlMarkdown(html, finalUrl);
					if (extracted) {
						return {
							url: finalUrl,
							title: extracted.title,
							content: extracted.markdown,
							source: "apple",
							provider: "apple_http",
							status: 200,
						};
					}
				} catch {
					signal.throwIfAborted();
				}
			} else {
				await finalResponse.body?.cancel();
			}
		}
		return this.readWeb(finalUrl, signal, planType);
	}

	private async readWeb(
		url: string,
		signal: AbortSignal,
		planType?: string,
	): Promise<StoredWebPage> {
		try {
			await assertPublicHost(url, signal);
		} catch (error) {
			signal.throwIfAborted();
			if (!(error instanceof UnsafeUrlError))
				throw new PageReadError(
					"DNS_LOOKUP_FAILED",
					"The public hostname could not be checked. Please retry.",
					502,
					"failed",
					url,
				);
			throw new PageReadError(
				"BLOCKED_URL",
				"The destination could not be verified as a public website.",
				400,
				"invalid",
			);
		}
		const baseLimit = Number(this.env.FIRECRAWL_DAILY_LIMIT ?? 25);
		if (!Number.isInteger(baseLimit) || baseLimit < 0)
			throw new PageReadError(
				"PROVIDER_CONFIGURATION",
				"Webpage reading is temporarily unavailable.",
				503,
			);
		// Reserve a protected daily Firecrawl pool for Pro/Enterprise subscribers so
		// anonymous traffic exhausting the base cap cannot block paid users.
		const effectiveLimit =
			baseLimit > 0 && (planType === "pro" || planType === "enterprise")
				? Math.max(baseLimit * 4, 100)
				: baseLimit;
		const openCircuits = await loadOpenCircuits(this.env.DB, this.ctx);
		if (
			await isProviderCircuitOpen(
				openCircuits,
				"fetch:firecrawl",
				this.env.FIRECRAWL_API_KEY,
				this.env.DB,
				this.ctx,
			)
		) {
			throw new PageReadError(
				"PROVIDER_UNAVAILABLE",
				"The webpage reading provider is temporarily unavailable.",
				503,
				"failed",
				url,
				"firecrawl",
			);
		}
		if (!(await this.database.reserveWebFetch(effectiveLimit)))
			throw new PageReadError(
				"PROVIDER_BUDGET_EXCEEDED",
				"The daily webpage reading allowance has been reached. Try again tomorrow.",
				429,
				"limited",
				url,
				"firecrawl",
			);
		signal.throwIfAborted();
		const response = await fetch("https://api.firecrawl.dev/v2/scrape", {
			method: "POST",
			redirect: "manual",
			signal,
			headers: {
				"Content-Type": "application/json",
				...(this.env.FIRECRAWL_API_KEY
					? { Authorization: `Bearer ${this.env.FIRECRAWL_API_KEY}` }
					: {}),
			},
			body: JSON.stringify({
				url,
				formats: ["markdown"],
				onlyMainContent: true,
				maxAge: 0,
				storeInCache: false,
				skipTlsVerification: false,
				timeout: 20_000,
			}),
		});
		if (!response.ok) {
			if (isFatalProviderStatus(response.status)) {
				const detail = (await response.text().catch(() => "")).slice(0, 200);
				await tripProviderCircuit(this.env.DB, this.ctx, {
					provider: "fetch:firecrawl",
					httpStatus: response.status,
					detail,
					apiKey: this.env.FIRECRAWL_API_KEY,
					alertUrl: this.env.TELEGRAM_ALERT_BOT_URL,
				});
			} else {
				await response.body?.cancel();
			}
			throw new PageReadError(
				response.status === 429 || response.status === 402
					? "PROVIDER_RATE_LIMITED"
					: "PROVIDER_FAILED",
				"The webpage reading provider is temporarily unavailable.",
				response.status === 429 || response.status === 402 ? 429 : 502,
				response.status === 429 || response.status === 402 ? "limited" : "failed",
				url,
				"firecrawl",
				response.status,
			);
		}
		let payload: unknown;
		try {
			payload = JSON.parse(await readText(response));
		} catch {
			signal.throwIfAborted();
			throw new PageReadError(
				"PROVIDER_INVALID_RESPONSE",
				"The webpage provider returned an invalid or oversized response.",
				502,
				"failed",
				url,
				"firecrawl",
			);
		}
		const result = firecrawlSchema.safeParse(payload);
		if (!result.success)
			throw new PageReadError(
				"PROVIDER_INVALID_RESPONSE",
				"The webpage provider returned an invalid or oversized document.",
				502,
				"failed",
				url,
				"firecrawl",
			);
		const { markdown, metadata } = result.data.data;
		this.checkTarget(metadata.statusCode, url, "firecrawl", false, true);
		const trimmed = markdown.trim();
		if (
			!trimmed ||
			(trimmed.length < 2000 &&
				/^#\s*(?:access denied|just a moment|verify you are human|the page you.re looking for can.t be found)\b/im.test(
					trimmed,
				))
		)
			throw new PageReadError(
				"NO_USABLE_CONTENT",
				"The webpage did not provide readable content.",
				422,
				"no_content",
				url,
				"firecrawl",
				metadata.statusCode,
				false,
				true,
			);
		return {
			url,
			title: metadata.title ?? null,
			content: markdown,
			source: isAppleUrl(url) ? "apple" : "third_party",
			provider: "firecrawl",
			status: 200,
		};
	}

	private checkTarget(
		status: number,
		url: string,
		provider: string,
		cacheHit = false,
		spentProviderBudget = false,
		candidates?: string[],
	): void {
		if (status >= 200 && status < 300) return;
		const missing = status === 404 || status === 410;
		const hasCandidates = missing && candidates && candidates.length > 0;
		throw new PageReadError(
			missing
				? "PAGE_NOT_FOUND"
				: status === 429
					? "UPSTREAM_RATE_LIMITED"
					: status === 401 || status === 403
						? "ACCESS_BLOCKED"
						: "UPSTREAM_FAILED",
			missing
				? hasCandidates
					? "The target website reports that this page does not exist. Closest indexed Apple documentation URLs:"
					: "The target website reports that this page does not exist."
				: "The target website did not allow the page to be read.",
			missing ? 404 : status === 429 ? 429 : 502,
			missing ? "no_content" : status === 429 ? "limited" : "failed",
			url,
			provider,
			status,
			cacheHit,
			spentProviderBudget,
			hasCandidates ? candidates : undefined,
		);
	}
}
