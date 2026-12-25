import type { WaitUntilContext } from "../services/d1-utils.js";
import type { AppConfig, Services } from "../services/types.js";
import { logger } from "../shared/logger.js";
import type { Env } from "../shared/types.js";
import { PageReader } from "./page-reader.js";
import { RAGService } from "./rag.js";
import { RateLimitService } from "./rate-limit.js";
import { ToolCallLogger } from "./tool-call-logger.js";

export async function createServices(
	env: Env,
	ctx: WaitUntilContext,
	channel: "mcp" | "cli",
): Promise<Services> {
	try {
		const rag = new RAGService(createAppConfig(env), env, ctx, channel);
		const rateLimit = new RateLimitService(env.DB);
		const logger = new ToolCallLogger(env.DB, ctx, env.JWT_SECRET);

		return {
			rag,
			pages: new PageReader(rag.database, env, ctx),
			database: rag.database,
			rateLimit,
			logger,
			db: env.DB,
			ctx,
		};
	} catch (error) {
		await logger.error(
			`Service initialization failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		throw error;
	}
}

function createAppConfig(env: Env): AppConfig {
	return {
		RAG_DB_HOST: env.RAG_DB_HOST,
		RAG_DB_PORT: parseInt(env.RAG_DB_PORT, 10),
		RAG_DB_DATABASE: env.RAG_DB_DATABASE,
		RAG_DB_USER: env.RAG_DB_USER,
		RAG_DB_PASSWORD: env.RAG_DB_PASSWORD,
		RAG_DB_SSLMODE: env.RAG_DB_SSLMODE,
		HYPERDRIVE_CONNECTION_STRING: env.HYPERDRIVE?.connectionString,
	};
}
