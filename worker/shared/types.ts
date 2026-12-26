export interface Env {
	// Cloudflare Bindings
	DB: D1Database;
	HYPERDRIVE?: Hyperdrive;
	ASSETS: Fetcher;
	AI?: Ai;

	// API: Authentication secrets
	JWT_SECRET: string;
	ADMIN_PASSWORD: string;

	// API: Stripe Configuration
	STRIPE_SECRET_KEY: string;
	STRIPE_WEBHOOK_SECRET: string;
	STRIPE_PRICE_ID_PRO_WEEKLY: string;
	STRIPE_PRICE_ID_PRO_MONTHLY: string;
	STRIPE_PRICE_ID_PRO_SEMIANNUAL: string;
	STRIPE_PRICE_ID_PRO_ANNUAL: string;
	STRIPE_PRICE_ID_PRO_ONETIME_WEEKLY: string;
	STRIPE_PRICE_ID_PRO_ONETIME_MONTHLY: string;
	STRIPE_PRICE_ID_PRO_ONETIME_SEMIANNUAL: string;
	STRIPE_PRICE_ID_PRO_ONETIME_ANNUAL: string;
	STRIPE_PRICE_ID_PRO_ONETIME_WEEKLY_CNY: string;
	STRIPE_PRICE_ID_PRO_ONETIME_MONTHLY_CNY: string;
	STRIPE_PRICE_ID_PRO_ONETIME_SEMIANNUAL_CNY: string;
	STRIPE_PRICE_ID_PRO_ONETIME_ANNUAL_CNY: string;

	// API: OAuth
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	GITHUB_CLIENT_ID?: string;
	GITHUB_CLIENT_SECRET?: string;

	// API: Email (Resend)
	RESEND_API_KEY?: string;
	RESEND_FROM_EMAIL?: string;

	// RAG Database (PostgreSQL - shared by MCP + Collector)
	RAG_DB_HOST: string;
	RAG_DB_PORT: string;
	RAG_DB_DATABASE: string;
	RAG_DB_USER: string;
	RAG_DB_PASSWORD: string;
	RAG_DB_SSLMODE: string;

	// DeepInfra (shared by MCP + Collector)
	DEEPINFRA_API_KEY: string;
	SILICONFLOW_API_KEY?: string;
	EMBEDDING_PRIMARY?: "DeepInfra" | "SiliconFlow";
	TYPESAFE_API_KEY?: string;
	ZENMUX_API_KEY?: string;
	MODEL_COST_CNY_PER_USD?: string;
	FIRECRAWL_API_KEY?: string;
	FIRECRAWL_DAILY_LIMIT?: string;

	// Collector Configuration
	BATCH_SIZE?: string;
	FORCE_UPDATE_ALL?: string;

	// Telegram Notifications
	TELEGRAM_DEFAULT_BOT_URL?: string;
	TELEGRAM_ALERT_BOT_URL?: string;
	TELEGRAM_STATS_BOT_URL?: string;
}
