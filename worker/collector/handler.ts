import postgres from "postgres";
import { createModelUsageRecorder, type ModelUsageRecorder } from "../services/model-usage.js";
import {
	formatOutageDuration,
	recordOpsOutage,
	recordOpsRecovery,
} from "../shared/ops-alert-state.js";
import { isTransientPostgresConnectionError } from "../shared/postgres-retry.js";
import type { Env } from "../shared/types.js";
import { AppleDocCollector } from "./AppleDocCollector.js";
import { COLLECTOR_CONNECTION_PARAMETERS, PostgreSQLManager } from "./PostgreSQLManager.js";
import type { BatchConfig } from "./types/index.js";
import { logger } from "./utils/logger.js";
import { configureTelegram, notifyAlert, notifyStats } from "./utils/telegram-notifier.js";

const PG_OUTAGE_KEY = "postgres:collector";

function extractRootError(error: unknown): string {
	if (error instanceof Error) {
		return error.cause instanceof Error
			? `${error.message} (${error.cause.message})`
			: error.message;
	}
	return String(error);
}

function isConnectivityFailure(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 6 && current != null; depth++) {
		if (isTransientPostgresConnectionError(current)) return true;
		current = current instanceof Error ? current.cause : null;
	}
	return false;
}

export async function handleScheduled(env: Env): Promise<void> {
	const modelUsage = createModelUsageRecorder(env.DB);
	configureTelegram(env.TELEGRAM_STATS_BOT_URL, env.TELEGRAM_ALERT_BOT_URL);
	logger.setAlertUrl(env.TELEGRAM_ALERT_BOT_URL);
	const shouldRunHourlyMaintenance = new Date().getUTCMinutes() < 5;

	try {
		if (shouldRunHourlyMaintenance) {
			await env.DB.prepare(
				"DELETE FROM quota_reservations WHERE created_at<unixepoch()-86400",
			).run();
			await env.DB.prepare("DELETE FROM oauth_attempts WHERE expires_at<=unixepoch()").run();
			await env.DB.prepare("DELETE FROM admin_sessions WHERE expires_at<=unixepoch()").run();
			await env.DB.prepare("DELETE FROM web_sessions WHERE expires_at<=unixepoch()").run();
			await env.DB.prepare(
				`DELETE FROM usage_counters
				 WHERE (period = 'minute' AND window_start < datetime('now', '-2 days'))
				    OR (period = 'weekly' AND window_start < datetime('now', '-14 days'))`,
			).run();
		}
		await processAppleContent(env, shouldRunHourlyMaintenance, modelUsage.record);
	} catch (error) {
		const reason = extractRootError(error);
		if (isConnectivityFailure(error)) {
			const transition = await recordOpsOutage(env.DB, PG_OUTAGE_KEY, reason);
			logger.warn(
				`PostgreSQL unreachable (${transition.kind}, count=${transition.failureCount}): ${reason}`,
			);
			if (transition.shouldAlert) {
				const target = `${env.RAG_DB_HOST}:${env.RAG_DB_PORT || "5432"}`;
				const alertText =
					transition.kind === "reminder"
						? `PostgreSQL still unreachable (${target}) for ${formatOutageDuration(transition.durationMs)} (${transition.failureCount} skipped ticks): ${reason}`
						: `PostgreSQL unreachable (${target}): ${reason}\nCollector runs will pause cleanly and notify once recovered.`;
				await notifyAlert(alertText);
			}
			return;
		}
		await logger.error(`Worker execution failed: ${reason}`);
		throw error;
	} finally {
		await modelUsage.flush();
	}
}

async function processAppleContent(
	env: Env,
	shouldDiscoverVideos: boolean,
	recordUsage: ModelUsageRecorder,
): Promise<void> {
	const config: BatchConfig = {
		batchSize: Number.parseInt(env.BATCH_SIZE || "30", 10),
		forceUpdateAll: env.FORCE_UPDATE_ALL === "true",
	};
	const startTime = Date.now();

	logger.info(`Database connecting: ${env.RAG_DB_HOST}:${env.RAG_DB_PORT}/${env.RAG_DB_DATABASE}`);

	const createClient = () =>
		postgres({
			host: env.RAG_DB_HOST,
			port: Number.parseInt(env.RAG_DB_PORT || "5432", 10),
			database: env.RAG_DB_DATABASE,
			username: env.RAG_DB_USER,
			password: env.RAG_DB_PASSWORD || "",
			ssl: env.RAG_DB_SSLMODE !== "disable",
			max: 1,
			idle_timeout: 0,
			connect_timeout: 15,
			keep_alive: 30,
			prepare: false,
			connection: COLLECTOR_CONNECTION_PARAMETERS,
			transform: { undefined: null },
			onnotice: () => {},
		});

	const dbManager = new PostgreSQLManager(createClient);
	const collector = new AppleDocCollector(
		dbManager,
		{ siliconFlowApiKey: env.SILICONFLOW_API_KEY, deepInfraApiKey: env.DEEPINFRA_API_KEY },
		config,
		recordUsage,
	);

	try {
		// Preflight check absorbs short blips via retry and short-circuits cleanly on sustained VPS outages.
		await dbManager.verifyConnection();

		const recovery = await recordOpsRecovery(env.DB, PG_OUTAGE_KEY);
		if (recovery.recovered) {
			const summary = `PostgreSQL recovered (${env.RAG_DB_HOST}:${env.RAG_DB_PORT || "5432"}) after ${formatOutageDuration(recovery.durationMs)} (${recovery.failureCount} skipped ticks). Normal collection resumed.`;
			logger.info(summary);
			await notifyAlert(summary);
		}

		if (shouldDiscoverVideos) {
			try {
				const newVideos = await collector.discoverVideos();
				if (newVideos > 0) logger.info(`Discovered ${newVideos} new video URLs`);
			} catch (error) {
				if (isConnectivityFailure(error)) throw error;
				const message = error instanceof Error ? error.message : String(error);
				if (message.includes("HTTP 524")) logger.warn("Video discovery skipped (timeout)");
				else await logger.error(`Video discovery failed: ${message}`);
			}
		}

		logger.info("Starting hot radar pass (up to 40 framework & release-note URLs)");
		const radarResult = await collector.executeRadar(40);

		logger.info(`Starting deep sweep batch of ${config.batchSize} URLs`);
		const result = await collector.execute();
		const durationSeconds = Math.round((Date.now() - startTime) / 1000);

		logger.info(
			`Collector completed in ${durationSeconds}s: radar=${radarResult.claimed}(304:${radarResult.notModified},upd:${radarResult.updated}), sweep=${result.claimed}(304:${result.notModified},upd:${result.updated}), chunks=${radarResult.totalChunks + result.totalChunks}`,
		);

		if (shouldDiscoverVideos) {
			const stats = await dbManager.getStats();
			const statsMessage =
				`Collector Completed\n` +
				`${durationSeconds}s | radar ${radarResult.claimed} (304:${radarResult.notModified}, upd:${radarResult.updated}, events:${radarResult.eventsRecorded}) | sweep ${result.claimed} (304:${result.notModified}, upd:${result.updated}, events:${result.eventsRecorded})\n` +
				`Searchable: ${stats.indexed_docs} docs, ${stats.indexed_videos} videos (${stats.indexed_wwdc} WWDC)\n` +
				`Readable pages: ${stats.readable_pages} | Indexed: ${stats.indexed_pages} | Chunks: ${stats.chunks_total}`;

			logger.info(statsMessage);
			await notifyStats(statsMessage);
		}
	} finally {
		await dbManager.close();
	}
}
