import type { EmbeddingAttempts } from "../../shared/embedding-attempt";

export type EmbeddingAttempt = EmbeddingAttempts[number] & {
	/** Compact, redacted upstream error reason (logged/alerted in memory, not persisted to D1). */
	detail?: string;
};

export interface ModelUsageEvent {
	category: "jev" | "embedding" | "reranking";
	model?: string;
	provider?: string;
	operationId?: string;
	attemptNo?: number;
	timeoutMs?: number;
	elapsedMs?: number;
	attemptOutcome?: string;
	httpStatus?: number;
	inputTokens?: number;
	currency?: "USD" | "CNY";
	costNanos?: number;
	costSource?: "estimated" | "reported";
}

export type ModelUsageRecorder = (event: ModelUsageEvent) => void;

export function pricedModelUsage(
	category: ModelUsageEvent["category"],
	inputTokens: unknown,
	currency: NonNullable<ModelUsageEvent["currency"]>,
	nanosPerToken: number,
): ModelUsageEvent {
	if (typeof inputTokens !== "number" || !Number.isSafeInteger(inputTokens) || inputTokens < 0) {
		return { category };
	}
	const costNanos = inputTokens * nanosPerToken;
	return Number.isSafeInteger(costNanos)
		? { category, inputTokens, currency, costNanos, costSource: "estimated" }
		: { category, inputTokens };
}

export function createModelUsageRecorder(
	db: D1Database,
	channel?: "mcp" | "cli",
	requestId?: string,
) {
	const events: Array<ModelUsageEvent & { createdAt: string; attempt?: EmbeddingAttempt }> = [];
	const record = (event: ModelUsageEvent, attempt?: EmbeddingAttempt) => {
		events.push({ ...event, attempt, createdAt: new Date().toISOString() });
	};

	return {
		record,
		async flush(): Promise<void> {
			if (!events.length) return;
			const batch = events.splice(0);
			try {
				await db.batch(
					batch.map((event) =>
						db
							.prepare(
								`INSERT INTO model_usage_events
							(created_at, category, channel, input_tokens, currency, cost_nanos, cost_source,
							 request_id, provider, attempt_no, timeout_ms, elapsed_ms, attempt_outcome, http_status, model)
							VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
							)
							.bind(
								event.createdAt,
								event.category,
								channel ?? null,
								event.inputTokens ?? null,
								event.currency ?? null,
								event.costNanos ?? null,
								event.costSource ?? null,
								requestId ?? event.operationId ?? null,
								event.attempt?.provider ?? event.provider ?? null,
								event.attempt?.attempt ?? event.attemptNo ?? null,
								event.attempt?.timeout_ms ?? event.timeoutMs ?? null,
								event.attempt?.elapsed_ms ?? event.elapsedMs ?? null,
								event.attempt?.outcome ?? event.attemptOutcome ?? null,
								event.attempt?.http_status ?? event.httpStatus ?? null,
								event.model ?? null,
							),
					),
				);
			} catch (error) {
				console.error(`Model usage write failed for ${batch.length} attempts: ${String(error)}`);
			}
		},
	};
}
