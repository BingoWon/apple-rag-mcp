import { ModelRequestError } from "./model-request.js";
export const EMBEDDING_DIMENSIONS = 2560;
export const JEV_MODEL = "jev-1.16.0";
export const ZENMUX_JEV_MODEL = "typesafe/jev-1.16";
export const MICROSOFT_DECISION_MODEL = "microsoft/microsoft-decision-1.1";

function decodeEmbeddingValues(raw: unknown): number[] {
	if (Array.isArray(raw)) {
		if (raw.length !== EMBEDDING_DIMENSIONS || !raw.every(Number.isFinite)) {
			throw new ModelRequestError("Invalid embedding vector", true);
		}
		return raw as number[];
	}
	if (typeof raw === "string") {
		let binary: string;
		try {
			binary = atob(raw);
		} catch {
			throw new ModelRequestError("Invalid base64 embedding vector", true);
		}
		if (binary.length !== EMBEDDING_DIMENSIONS * Float32Array.BYTES_PER_ELEMENT) {
			throw new ModelRequestError("Invalid embedding vector", true);
		}
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		const view = new DataView(bytes.buffer);
		const values = new Array<number>(EMBEDDING_DIMENSIONS);
		for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
			const value = view.getFloat32(i * 4, true);
			if (!Number.isFinite(value)) throw new ModelRequestError("Invalid embedding vector", true);
			values[i] = value;
		}
		return values;
	}
	throw new ModelRequestError("Invalid embedding vector", true);
}

export function normalizedVector(vector: unknown) {
	const values = decodeEmbeddingValues(vector);
	const norm = Math.hypot(...values);
	if (!norm || !Number.isFinite(norm)) throw new ModelRequestError("Invalid embedding norm", true);
	return values.map((value) => value / norm);
}

export interface DecisionResponse {
	model?: string;
	answers?: Record<string, { type?: string; score?: number }>;
	usage?: { input_tokens?: number };
}
export function decisionScores(data: DecisionResponse | null, requested: string, ids: string[]) {
	const model = data?.model;
	if (
		typeof model !== "string" ||
		!(model === requested || (requested === ZENMUX_JEV_MODEL && model.startsWith(requested + ".")))
	)
		throw new ModelRequestError("Unexpected decision model in response", false);
	const scores = ids.map((id) => {
		const answer = data?.answers?.[id];
		if (
			answer?.type !== "score" ||
			typeof answer.score !== "number" ||
			!Number.isFinite(answer.score) ||
			answer.score < 0 ||
			answer.score > 3
		)
			throw new ModelRequestError("Missing or invalid decision score for " + id, false);
		return answer.score;
	});
	return { scores, model };
}
export function validateScores(scores: unknown, count: number): asserts scores is number[] {
	if (!Array.isArray(scores) || scores.length !== count || !scores.every(Number.isFinite))
		throw new ModelRequestError("Incomplete or invalid reranking scores", false);
}
export function singleVector(data: { data?: { embedding?: unknown }[] } | null) {
	return normalizedVector(data?.data?.length === 1 ? data.data[0].embedding : undefined);
}
