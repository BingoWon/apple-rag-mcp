import type { BrowseData, BrowseInput } from "../../shared/browse.js";
import type { WaitUntilContext } from "../services/d1-utils.js";
import type { PageReader, StoredWebPage } from "../services/page-reader.js";
import type { ToolCallLogger } from "../services/tool-call-logger.js";
import type { StaleCacheRead } from "../shared/edge-cache.js";
import type { RequestTiming } from "../shared/timing.js";

export interface SearchTrace {
	requestId: string;
	ray?: string;
	ingress?: string;
	country?: string;
}

export interface CachedSearchPayload {
	results: SearchResult[];
	additionalUrls: AdditionalUrl[];
	top1Score?: number | null;
}

export interface RAGQuery {
	trace?: SearchTrace;
	startedAt?: number;
	query: string;
	result_count?: number;
	signal?: AbortSignal;
	timing?: RequestTiming;
	prefetchedCache?: Promise<StaleCacheRead<CachedSearchPayload>>;
}

export interface AdditionalUrl {
	url: string;
	title: string | null;
	characterCount: number;
}

export interface RAGResult {
	success: boolean;
	query: string;
	results: SearchResult[];
	additionalUrls: AdditionalUrl[];
	count: number;
	processing_time_ms: number;
	degradations: string[];
	cacheHit?: boolean;
	top1Score?: number | null;
}

export interface SearchResult {
	id: string;
	url: string;
	title: string | null;
	content: string;
	contentLength: number;
	chunk_index: number;
	total_chunks: number;
	mergedChunkIndices?: number[];
}

export interface Services {
	rag: RAGService;
	pages: PageReader;
	database: DatabaseService;
	logger: ToolCallLogger;
	rateLimit: RateLimitService;
	db?: D1Database;
	ctx?: WaitUntilContext;
}

export interface RAGService {
	query(request: RAGQuery): Promise<RAGResult>;
}

export interface AuthContext {
	isAuthenticated: boolean;
	userId?: string;
	email?: string;
	credentialId?: string;
	sessionId?: string;
	planType?: string;
	authMethod?: "anonymous" | "token" | "ip" | "oauth" | "api_key";
}

export interface UserTokenData {
	userId: string;
	email: string;
	name: string;
	credentialId?: string;
	planType?: string;
}

export const MCP_TOKEN_FORMAT = /^at_[a-f0-9]{32}$/;

export interface DatabaseService {
	browse(input: BrowseInput, signal: AbortSignal): Promise<BrowseData>;
	semanticSearch(embedding: number[], options: SearchOptions): Promise<SearchResult[]>;
	keywordSearch(query: string, options: SearchOptions): Promise<SearchResult[]>;
	getPageByUrl(url: string): Promise<PageResult | null>;
	suggestAppleDocUrls?(url: string, limit?: number): Promise<string[]>;
	getCachedPage(url: string): Promise<StoredWebPage | null>;
	cachePage(requestedUrl: string, page: StoredWebPage): Promise<void>;
	reserveWebFetch(limit: number): Promise<boolean>;
	enqueuePage(url: string): Promise<void>;
	close(): Promise<void>;
}

export interface EmbeddingService {
	createEmbedding(
		text: string,
		signal?: AbortSignal,
		onFallback?: (reason: string) => void,
		deadlineSignal?: AbortSignal,
	): Promise<number[]>;
}

export interface SearchOptions {
	resultCount?: number;
	signal?: AbortSignal;
	timing?: RequestTiming;
}

export interface PageResult {
	id: string;
	url: string;
	title: string | null;
	content: string;
}

export interface AppConfig {
	RAG_DB_HOST: string;
	RAG_DB_PORT: number;
	RAG_DB_DATABASE: string;
	RAG_DB_USER: string;
	RAG_DB_PASSWORD: string;
	RAG_DB_SSLMODE: string;
	HYPERDRIVE_CONNECTION_STRING?: string;
}

export interface RateLimitResult {
	allowed: boolean;
	limit: number;
	remaining: number;
	resetAt: string;
	planType: string;
	limitType: "weekly" | "minute";
	minuteLimit?: number;
	minuteRemaining?: number;
	minuteResetAt?: string;
	reservation?: string;
}

export interface RateLimitService {
	getStatus(clientIP: string, authContext: AuthContext): Promise<RateLimitResult>;
	checkLimits(
		clientIP: string,
		authContext: AuthContext,
		requestId?: string,
	): Promise<RateLimitResult>;
	refund(result: RateLimitResult): Promise<void>;
}
