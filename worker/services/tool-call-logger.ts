import type { ToolOutcome } from "../../shared/tool-outcomes.js";
import { backgroundD1Write, type WaitUntilContext } from "../services/d1-utils.js";
import type { OperationContext } from "./operation-context.js";
import { visitorKey } from "./usage-retention";

interface LogEntry extends OperationContext {
	userId: string;
	responseTimeMs: number;
	statusCode?: number;
	reason?: string | null;
	outcome: ToolOutcome;
	ipAddress?: string;
	countryCode?: string | null;
	timingMs?: string | null;
}
export interface SearchLogEntry extends LogEntry {
	requestedQuery: string;
	actualQuery: string;
	resultCount: number;
	cacheHit?: boolean;
	top1Score?: number | null;
}
export interface FetchLogEntry extends LogEntry {
	requestedUrl: string;
	actualUrl: string;
	pageId?: string | null;
	contentSource?: string | null;
	provider?: string | null;
	upstreamStatus?: number | null;
	cacheHit?: boolean;
}

export class ToolCallLogger {
	constructor(
		private d1: D1Database,
		private ctx: WaitUntilContext,
		private secret: string,
	) {}
	logSearch(entry: SearchLogEntry): void {
		this.write("search_logs", entry, {
			requested_query: entry.requestedQuery,
			actual_query: entry.actualQuery,
			result_count: entry.resultCount,
			cache_hit: entry.cacheHit ? 1 : 0,
			top1_score: entry.top1Score ?? null,
			timing_ms: entry.timingMs ?? null,
		});
	}
	logFetch(entry: FetchLogEntry): void {
		this.write("fetch_logs", entry, {
			requested_url: entry.requestedUrl,
			actual_url: entry.actualUrl,
			page_id: entry.pageId ?? null,
			content_source: entry.contentSource ?? null,
			provider: entry.provider ?? null,
			upstream_status: entry.upstreamStatus ?? null,
			cache_hit: entry.cacheHit ? 1 : 0,
			timing_ms: entry.timingMs ?? null,
		});
	}
	logBrowse(
		entry: LogEntry & { requestedUrl: string; resultCount: number; cacheHit?: boolean },
	): void {
		this.write("browse_logs", entry, {
			requested_url: entry.requestedUrl,
			result_count: entry.resultCount,
			cache_hit: entry.cacheHit ? 1 : 0,
			timing_ms: entry.timingMs ?? null,
		});
	}
	private write(
		table: "search_logs" | "fetch_logs" | "browse_logs",
		entry: LogEntry,
		fields: Record<string, string | number | null>,
	): void {
		const fieldsToSave = {
			user_id: entry.userId,
			channel: entry.channel,
			credential_id: entry.credentialId ?? null,
			session_id: entry.sessionId ?? null,
			auth_method: entry.authMethod ?? null,
			request_id: entry.requestId ?? null,
			reported_client: entry.reportedClient ?? null,
			client_name: entry.clientName ?? null,
			client_version: entry.clientVersion ?? null,
			response_time_ms: entry.responseTimeMs,
			status_code: entry.statusCode ?? 200,
			error_code: entry.reason ?? null,
			outcome: entry.outcome,
			ip_address: entry.ipAddress ?? null,
			country_code: entry.countryCode ?? null,
			created_at: new Date().toISOString(),
			...fields,
		};
		backgroundD1Write(
			this.ctx,
			async () => {
				const values = {
					...fieldsToSave,
					visitor_key: await visitorKey(this.secret, entry.userId),
				};
				await this.d1
					.prepare(
						`INSERT INTO ${table} (${Object.keys(values).join(",")}) SELECT ${Object.keys(values)
							.map(() => "?")
							.join(",")} WHERE ? GLOB 'anon_*' OR EXISTS (SELECT 1 FROM users WHERE id=?)`,
					)
					.bind(...Object.values(values), entry.userId, entry.userId)
					.run();
			},
			table,
		);
	}
}
