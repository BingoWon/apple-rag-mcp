import { z } from "zod";

export const embeddingAttempts = z.array(
	z.object({
		provider: z.enum(["SiliconFlow", "DeepInfra"]),
		attempt: z.number().int().positive(),
		timeout_ms: z.number().int().positive(),
		elapsed_ms: z.number().int().nonnegative(),
		outcome: z.enum([
			"success",
			"timeout",
			"cancelled",
			"superseded",
			"http_error",
			"invalid_response",
			"network_error",
		]),
		http_status: z.number().int().nullish(),
	}),
);
export type EmbeddingAttempts = z.infer<typeof embeddingAttempts>;
