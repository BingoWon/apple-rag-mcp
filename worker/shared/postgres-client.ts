import postgres from "postgres";
import type { Env } from "./types";

const profiles = {
	monitor: { connect: 5, statement: 5000 },
	stats: { connect: 5, statement: 10_000 },
	updates: { connect: 5, statement: 10_000 },
	seo: { connect: 8, statement: 8_000 },
	digest: { connect: 10, statement: 20_000 },
} as const;

// Short-lived clients for a single request or scheduled report. Retrieval and
// collection own their pools, transactions and connection recovery separately.
export function openReportDatabase(env: Env, role: keyof typeof profiles) {
	const { connect, statement } = profiles[role];
	if (env.HYPERDRIVE && role !== "digest" && role !== "monitor") {
		return postgres(env.HYPERDRIVE.connectionString, {
			max: 1,
			idle_timeout: 10,
			connect_timeout: connect,
			prepare: false,
			transform: { undefined: null },
			onnotice: () => {},
		});
	}
	return postgres({
		host: env.RAG_DB_HOST,
		port: Number.parseInt(env.RAG_DB_PORT || "5432", 10),
		database: env.RAG_DB_DATABASE,
		username: env.RAG_DB_USER,
		password: env.RAG_DB_PASSWORD || "",
		ssl: env.RAG_DB_SSLMODE !== "disable",
		max: 1,
		idle_timeout: 10,
		connect_timeout: connect,
		prepare: false,
		connection: { application_name: "apple-rag-" + role, statement_timeout: statement },
		transform: { undefined: null },
		onnotice: () => {},
	});
}
