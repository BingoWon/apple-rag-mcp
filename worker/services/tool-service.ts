import { type BrowseData, browseInputSchema, CATALOG_ROOT } from "../../shared/browse.js";
import {
	type BrowseOutput,
	type FetchOutput,
	fetchInputSchema,
	type SearchOutput,
	searchInputSchema,
	type ToolError,
} from "../../shared/contracts.js";
import { cleanQuerySafely } from "../services/query-cleaner.js";
import { buildRateLimitMessage, extractClientInfo, searchTrace } from "../services/request-info.js";
import { readEdgeJsonWithStale, writeEdgeJsonWithStale } from "../shared/edge-cache.js";
import { recordFunnelEvent } from "../shared/funnel.js";
import type { RequestTiming } from "../shared/timing.js";
import { isAppleUrl, publicUrl } from "../shared/web-url.js";
import { accountStatus } from "./account.js";
import { CatalogError } from "./catalog.js";
import { operationContext } from "./operation-context.js";
import { PageReadError, pageEdgeCacheKey } from "./page-reader.js";
import { searchCacheKey } from "./rag.js";
import type { FetchLogEntry, SearchLogEntry } from "./tool-call-logger.js";
import { fetchOutput, searchOutput } from "./tool-results.js";
import type {
	AuthContext,
	CachedSearchPayload,
	PageResult,
	RateLimitResult,
	Services,
} from "./types.js";

export type Operation = "search" | "fetch" | "browse";
const BROWSE_CACHE_TTL_SECONDS = 300;
const BROWSE_STALE_TTL_SECONDS = 86_400;

export class ToolService {
	constructor(private services: Services) {}

	execute(
		name: "search",
		input: unknown,
		auth: AuthContext,
		request: Request,
		channel: "mcp" | "cli",
		signal?: AbortSignal,
		timing?: RequestTiming,
	): Promise<SearchOutput>;
	execute(
		name: "fetch",
		input: unknown,
		auth: AuthContext,
		request: Request,
		channel: "mcp" | "cli",
		signal?: AbortSignal,
		timing?: RequestTiming,
	): Promise<FetchOutput>;
	execute(
		name: "browse",
		input: unknown,
		auth: AuthContext,
		request: Request,
		channel: "mcp" | "cli",
		signal?: AbortSignal,
		timing?: RequestTiming,
	): Promise<BrowseOutput>;
	execute(
		name: Operation,
		input: unknown,
		auth: AuthContext,
		request: Request,
		channel: "mcp" | "cli",
		signal?: AbortSignal,
		timing?: RequestTiming,
	): Promise<SearchOutput | FetchOutput | BrowseOutput>;
	async execute(
		name: Operation,
		input: unknown,
		auth: AuthContext,
		request: Request,
		channel: "mcp" | "cli",
		signal = request.signal,
		timing?: RequestTiming,
	): Promise<SearchOutput | FetchOutput | BrowseOutput> {
		const parsed = {
			search: searchInputSchema,
			fetch: fetchInputSchema,
			browse: browseInputSchema,
		}[name].safeParse(input);
		if (!parsed.success)
			return rejectOperation(this.services.logger, name, input, auth, request, channel);
		const data = parsed.data;
		const start = Date.now();
		const context = operationContext(auth, request, channel);
		const { ip, country } = extractClientInfo(request);
		const actualQuery = "query" in data ? cleanQuerySafely(data.query) : undefined;
		const log = (
			details: Partial<SearchLogEntry & FetchLogEntry> & { outcome: SearchLogEntry["outcome"] },
		) =>
			logOperation(this.services.logger, name, input, auth, request, {
				...context,
				responseTimeMs: Date.now() - start,
				timingMs: timing?.toCompactJson() ?? null,
				...details,
				actualQuery,
			});

		// Speculatively start read-only edge cache lookups in parallel with D1 quota checks.
		// Cached payloads are strictly discarded if quota is denied.
		const browseCacheKey =
			"depth" in data && !data.revision
				? JSON.stringify([data.url ?? "", data.depth, data.page, data.limit])
				: null;
		const prefetchedBrowse = browseCacheKey
			? readEdgeJsonWithStale<BrowseData>("browse-v2", browseCacheKey)
			: undefined;
		const trimmedSearchQuery = actualQuery?.trim();
		const prefetchedSearch =
			"query" in data && trimmedSearchQuery && trimmedSearchQuery.length <= 10000
				? readEdgeJsonWithStale<CachedSearchPayload>(
						"search-v2",
						searchCacheKey(
							country ?? undefined,
							Math.min(Math.max(data.result_count ?? 4, 1), 10),
							trimmedSearchQuery,
						),
					)
				: undefined;
		let prefetchedPage: ReturnType<typeof readEdgeJsonWithStale<PageResult>> | undefined;
		if (!("depth" in data) && !("query" in data)) {
			try {
				prefetchedPage = readEdgeJsonWithStale<PageResult>(
					"page-v2",
					pageEdgeCacheKey(publicUrl(data.url)),
				);
			} catch {
				// Invalid URL will be rejected cleanly by PageReader.getPage
			}
		}

		let quota: RateLimitResult | undefined;
		try {
			signal.throwIfAborted();
			const quotaStart = Date.now();
			quota = await this.services.rateLimit.checkLimits(ip, auth, context.requestId);
			timing?.add("quota", Date.now() - quotaStart);
			signal.throwIfAborted();
			if (!quota.allowed) {
				recordFunnelEvent(this.services.db, this.services.ctx, "rate_limit_hit", channel);
				log({ outcome: "limited", statusCode: 429, reason: "RATE_LIMIT_EXCEEDED" });
				return {
					ok: false,
					request_id: context.requestId,
					account: accountStatus(auth, quota, channel),
					outcome: "limited",
					error: {
						code: "RATE_LIMIT_EXCEEDED",
						message: buildRateLimitMessage(quota, auth, channel),
						status: 429,
						retry_at: quota.limitType === "minute" ? quota.minuteResetAt : quota.resetAt,
					},
				};
			}
			let result: SearchOutput | FetchOutput | BrowseOutput;
			if ("depth" in data) {
				let listing: BrowseData | null = null;
				let staleListing: BrowseData | null = null;
				let browseCacheHit = false;
				if (prefetchedBrowse) {
					const cacheStart = Date.now();
					const cached = await prefetchedBrowse;
					signal.throwIfAborted();
					if (cached.state === "fresh") {
						listing = cached.value;
						browseCacheHit = true;
						timing?.add("cache", Date.now() - cacheStart, "browse");
					} else if (cached.state === "stale") {
						staleListing = cached.value;
					}
				}
				if (!listing) {
					const dbStart = Date.now();
					try {
						listing = await this.services.database.browse(data, signal);
						timing?.add("db", Date.now() - dbStart);
						signal.throwIfAborted();
						if (browseCacheKey) {
							writeEdgeJsonWithStale(
								"browse-v2",
								browseCacheKey,
								listing,
								BROWSE_CACHE_TTL_SECONDS,
								BROWSE_STALE_TTL_SECONDS,
								this.services.ctx,
							);
						}
					} catch (error) {
						if (staleListing && !signal.aborted && !(error instanceof CatalogError)) {
							timing?.add("cache", 0, "stale");
							listing = staleListing;
							browseCacheHit = true;
						} else {
							throw error;
						}
					}
				}
				result = {
					...listing,
					ok: true,
					outcome: "success",
					account: accountStatus(auth, quota, channel),
				};
				log({
					outcome: "success",
					statusCode: 200,
					resultCount: listing.items.length,
					cacheHit: browseCacheHit,
				});
			} else if ("query" in data) {
				const rag = await this.services.rag.query({
					query: actualQuery!,
					result_count: data.result_count,
					trace: searchTrace(request, context.requestId),
					startedAt: start,
					signal,
					timing,
					prefetchedCache: prefetchedSearch,
				});
				signal.throwIfAborted();
				result = searchOutput(rag, accountStatus(auth, quota, channel));
				log({
					outcome: result.outcome,
					statusCode: 200,
					resultCount: rag.count,
					reason: rag.degradations.join(",") || null,
					cacheHit: rag.cacheHit ?? false,
					top1Score: rag.top1Score ?? null,
				});
			} else {
				const page = await this.services.pages.getPage(
					data.url,
					signal,
					timing,
					quota.planType,
					prefetchedPage,
				);
				signal.throwIfAborted();
				result = fetchOutput(data.url, page, accountStatus(auth, quota, channel));
				log({
					outcome: result.outcome,
					statusCode: 200,
					reason: page.provider === "index" ? null : "LIVE_READ_FALLBACK",
					actualUrl: page.url,
					pageId: page.pageId,
					contentSource: page.source,
					provider: page.provider,
					upstreamStatus: page.provider === "index" ? null : page.status,
					cacheHit: page.cacheHit,
				});
			}
			return { ...result, request_id: context.requestId };
		} catch (error) {
			const shouldRefund = !(error instanceof PageReadError && error.spentProviderBudget);
			if (quota?.allowed && shouldRefund)
				await this.services.rateLimit
					.refund(quota)
					.catch(() => console.error("Quota refund failed for request", context.requestId));
			if (signal.aborted) {
				log({ outcome: "cancelled", statusCode: 499, reason: "REQUEST_CANCELLED" });
				signal.throwIfAborted();
			}
			if (name === "browse") {
				const e =
					error instanceof CatalogError
						? error
						: new CatalogError(
								503,
								"CATALOG_UNAVAILABLE",
								"The documentation catalog is temporarily unavailable.",
							);
				const outcome =
					e.status >= 500
						? "failed"
						: e.status === 404 || e.status === 422
							? "no_content"
							: "invalid";
				log({ outcome, statusCode: e.status, reason: e.code });
				return {
					ok: false,
					outcome,
					request_id: context.requestId,
					error: { code: e.code, message: e.message, status: e.status, ...e.detail },
				};
			}
			if (error instanceof PageReadError) {
				const source = error.url ? (isAppleUrl(error.url) ? "apple" : "third_party") : undefined;
				log({
					outcome: error.outcome,
					statusCode: error.status,
					reason: error.reason,
					actualUrl: error.url,
					provider: error.provider,
					upstreamStatus: error.upstreamStatus,
					cacheHit: error.cacheHit,
					contentSource: source,
				});
				return {
					ok: false,
					request_id: context.requestId,
					outcome: error.outcome,
					error: {
						code: error.reason,
						message: error.message,
						status: error.status,
						...(error.candidates?.length ? { candidates: error.candidates } : {}),
					},
					url: error.url,
					source,
					provider: error.provider,
					upstream_status: error.upstreamStatus,
					cache_hit: error.cacheHit,
				};
			}
			const code = name === "search" ? "SEARCH_FAILED" : "FETCH_FAILED";
			log({ outcome: "failed", statusCode: 500, reason: code });
			console.error(`${name} failed: ${error instanceof Error ? error.name : "unknown error"}`);
			return {
				ok: false,
				request_id: context.requestId,
				outcome: "failed",
				error: {
					code,
					message: `Failed to ${name === "search" ? "search documentation" : "retrieve the page"}. Please retry.`,
					status: 500,
				},
			};
		}
	}
}

function logUrl(value: unknown): string {
	if (typeof value !== "string") return "";
	try {
		const url = new URL(value);
		return ["http:", "https:"].includes(url.protocol)
			? (url.origin + url.pathname).slice(0, 2048)
			: "";
	} catch {
		return "";
	}
}

function logOperation(
	logger: Services["logger"],
	name: Operation,
	input: unknown,
	auth: AuthContext,
	request: Request,
	details: Partial<SearchLogEntry & FetchLogEntry> &
		Pick<SearchLogEntry, "outcome" | "responseTimeMs" | "channel" | "authMethod" | "requestId">,
): void {
	const { ip, country } = extractClientInfo(request);
	const value = input && typeof input === "object" ? input : {};
	const common = {
		userId: auth.userId || `anon_${ip}`,
		ipAddress: ip,
		countryCode: country,
		...details,
	};
	if (name === "search") {
		const query =
			"query" in value && typeof value.query === "string" ? value.query.slice(0, 10000) : "";
		logger?.logSearch({
			...common,
			requestedQuery: query,
			actualQuery: details.actualQuery ?? query,
			resultCount: details.resultCount ?? 0,
		});
	} else if (name === "browse") {
		let url = "";
		try {
			const u = new URL("url" in value && typeof value.url === "string" ? value.url : CATALOG_ROOT);
			if (
				u.origin === "https://developer.apple.com" &&
				!u.username &&
				!u.password &&
				/^\/documentation(?:\/|$)/i.test(u.pathname)
			)
				url = (u.origin + u.pathname + (details.outcome === "success" ? u.hash : "")).slice(
					0,
					2048,
				);
		} catch {}
		logger?.logBrowse({ ...common, requestedUrl: url, resultCount: details.resultCount ?? 0 });
	} else {
		const url = logUrl("url" in value ? value.url : undefined);
		logger?.logFetch({
			...common,
			requestedUrl: url,
			actualUrl: logUrl(details.actualUrl) || url,
		});
	}
}

export function rejectOperation(
	logger: Services["logger"],
	name: Operation,
	input: unknown,
	auth: AuthContext,
	request: Request,
	channel: "mcp" | "cli",
	code = "INVALID_ARGUMENTS",
	message = "Invalid tool arguments.",
	status = 400,
): ToolError {
	const context = operationContext(auth, request, channel);
	logOperation(logger, name, input, auth, request, {
		...context,
		outcome: "invalid",
		statusCode: status,
		reason: code,
		responseTimeMs: 0,
	});
	return {
		ok: false,
		request_id: context.requestId,
		outcome: "invalid",
		error: { code, message, status },
	};
}
