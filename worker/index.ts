import { originValidationResponse } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { MCP_CLIENT_HEADER } from "../shared/mcp-clients.js";
import { apiApp } from "./api/app.js";
import { reconcileBilling } from "./api/services/billing-reconciliation.js";
import { reconcileCheckouts } from "./api/services/stripe-checkout";
import { configureTelegram } from "./api/utils/telegram-notifier";
import { CLIAuthorization } from "./cli/authorization.js";
import { authorizationMetadata, cliOAuthRoutes } from "./cli/routes.js";
import { handleScheduled } from "./collector/handler.js";
import { INDEXNOW_KEY, INDEXNOW_KEY_PATH } from "./indexnow.js";
import { handleAccountRequest } from "./mcp/account.js";
import { HEALTH_STATUS, SERVER_MANIFEST } from "./mcp/manifest.js";
import { MCPProtocolHandler } from "./mcp/protocol-handler.js";
import { AuthMiddleware } from "./mcp-auth/auth-middleware.js";
import {
	MCP_OAUTH_ISSUER,
	MCPOAuthService,
	mcpAuthorizationServerMetadata,
	mcpProtectedResourceMetadata,
} from "./mcp-auth/mcp-oauth.js";
import { mcpOAuthRoutes } from "./mcp-auth/mcp-oauth-routes.js";
import {
	renderClientGuidePage,
	renderComparisonPage,
	renderDigestPage,
	renderDynamicSitemap,
	renderFrameworkPage,
} from "./seo-pages.js";
import type { WaitUntilContext } from "./services/d1-utils.js";
import { runScheduledDigests } from "./services/doc-digest.js";
import { createServices } from "./services/index.js";
import { checkServiceHealth } from "./services/service-health";
import { maintainUsage } from "./services/usage-retention";
import { recordFunnelEvent } from "./shared/funnel.js";
import { setGlobalAlertUrl } from "./shared/logger.js";
import { probeOpenProviderCircuits } from "./shared/provider-circuit.js";
import type { Env } from "./shared/types.js";
import { sitePage } from "./site-pages.js";

const MCP_HOSTNAME = "mcp.apple-rag.com";
const MCP_ALLOWED_ORIGIN_HOSTNAMES = ["apple-rag.com", "www.apple-rag.com", MCP_HOSTNAME];
const MCP_ALLOWED_ORIGINS = [
	"https://apple-rag.com",
	"https://www.apple-rag.com",
	`https://${MCP_HOSTNAME}`,
];
const MCP_ALLOWED_HEADERS = [
	MCP_CLIENT_HEADER,
	"X-Apple-RAG-Version",
	"Content-Type",
	"Authorization",
	"MCP-Protocol-Version",
	"Mcp-Method",
	"Mcp-Name",
	"Mcp-Session-Id",
	"Last-Event-ID",
];
const MCP_EXPOSED_HEADERS = ["WWW-Authenticate", "Server-Timing"];
const WELL_KNOWN_MCP = {
	name: SERVER_MANIFEST.name,
	url: SERVER_MANIFEST.endpoints.mcp,
	manifest: SERVER_MANIFEST.endpoints.manifest,
	description: SERVER_MANIFEST.description,
};

type HonoAppEnv = { Bindings: Env };

async function handleMCPRequest(c: {
	env: Env;
	executionCtx: WaitUntilContext;
	req: { raw: Request };
}) {
	const originRejection = originValidationResponse(c.req.raw, MCP_ALLOWED_ORIGIN_HOSTNAMES);
	if (originRejection) {
		return originRejection;
	}

	const handler = new MCPProtocolHandler(
		() => createServices(c.env, c.executionCtx, "mcp"),
		(request) =>
			new AuthMiddleware(c.env.DB, c.executionCtx, c.env.JWT_SECRET).optionalAuth(request),
		(event) => recordFunnelEvent(c.env.DB, c.executionCtx, event, "mcp"),
		(promise) => c.executionCtx.waitUntil(promise),
	);
	const response = handler.handleRequest(c.req.raw);
	c.executionCtx.waitUntil(response.catch(() => {}));
	return response;
}

// ─── Main App (apple-rag.com) ────────────────────────────────
const app = new Hono<HonoAppEnv>();

app.onError((err, c) => {
	console.error("Unhandled error:", err instanceof Error ? err.message : String(err));
	return c.json({ error: { message: "Internal server error" } }, 500);
});

app.get("/health", (c) =>
	c.json({ status: "ok", version: SERVER_MANIFEST.version }, 200, {
		"Cache-Control": "no-store",
		"CDN-Cache-Control": "no-store",
	}),
);

// ─── SEO ──────────────────────────────────────────────────────
app.get("/robots.txt", (c) => {
	// UI routes must remain crawlable for search engines to observe their noindex headers.
	const body = [
		"User-agent: *",
		"Allow: /",
		"",
		"Disallow: /api/",
		"Disallow: /oauth/",
		"",
		"Sitemap: https://apple-rag.com/sitemap.xml",
	].join("\n");
	return c.text(body, 200, {
		"Content-Type": "text/plain",
		"Cache-Control": "public, max-age=86400",
	});
});

app.get("/sitemap.xml", (c) => renderDynamicSitemap(c.env, (p) => c.executionCtx.waitUntil(p)));

app.get(INDEXNOW_KEY_PATH, (c) =>
	c.text(INDEXNOW_KEY, 200, {
		"Content-Type": "text/plain; charset=utf-8",
		"Cache-Control": "public, max-age=86400",
	}),
);

// ─── Programmatic SEO / GEO SSR Pages ─────────────────────────
app.get("/connect/:client", (c) => {
	const page = renderClientGuidePage(c.req.param("client").toLowerCase());
	return page ?? c.notFound();
});

app.get("/vs/:slug", (c) => {
	const page = renderComparisonPage(c.req.param("slug").toLowerCase());
	return page ?? c.notFound();
});

app.get("/updates/rss.xml", (c) => {
	const url = new URL(c.req.url);
	url.pathname = "/updates/rss.xml";
	return apiApp.fetch(new Request(url, c.req.raw), c.env, c.executionCtx);
});

app.get("/updates/feed.json", (c) => {
	const url = new URL(c.req.url);
	url.pathname = "/updates/feed.json";
	return apiApp.fetch(new Request(url, c.req.raw), c.env, c.executionCtx);
});

app.get("/updates/digest/:period/:key", (c) =>
	renderDigestPage(
		c.env,
		(p) => c.executionCtx.waitUntil(p),
		c.req.param("period"),
		c.req.param("key"),
	),
);

app.get("/updates/framework/:slug", (c) =>
	renderFrameworkPage(c.env, (p) => c.executionCtx.waitUntil(p), c.req.param("slug")),
);

app.route("/api", apiApp);
app.route("/oauth/cli", cliOAuthRoutes);
app.use(
	"/.well-known/*",
	cors({
		origin: "*",
		allowMethods: ["GET", "OPTIONS"],
	}),
);
app.get("/.well-known/oauth-authorization-server", (c) =>
	c.json(authorizationMetadata(new URL(c.req.url).origin)),
);
app.get("/.well-known/oauth-protected-resource/mcp", (c) =>
	c.json(mcpProtectedResourceMetadata(MCP_OAUTH_ISSUER, `${new URL(c.req.url).origin}/mcp`), 200, {
		"Cache-Control": "public, max-age=3600",
	}),
);

app.use(
	"/mcp",
	cors({
		origin: MCP_ALLOWED_ORIGINS,
		allowMethods: ["POST", "OPTIONS"],
		allowHeaders: MCP_ALLOWED_HEADERS,
		exposeHeaders: MCP_EXPOSED_HEADERS,
	}),
);
app.use(
	"/mcp/*",
	cors({
		origin: MCP_ALLOWED_ORIGINS,
		allowMethods: ["GET", "OPTIONS"],
		allowHeaders: MCP_ALLOWED_HEADERS,
		exposeHeaders: MCP_EXPOSED_HEADERS,
	}),
);

app.get("/mcp/health", (c) => c.json({ ...HEALTH_STATUS, timestamp: new Date().toISOString() }));

app.get("/mcp/account", (c) => handleAccountRequest(c.req.raw, c.env, c.executionCtx));

app.get("/mcp/manifest", (c) =>
	c.json(SERVER_MANIFEST, 200, { "Cache-Control": "public, max-age=3600" }),
);

app.post("/mcp", (c) => handleMCPRequest(c));

app.on(["GET", "DELETE", "PUT", "PATCH", "HEAD"], "/mcp", (c) =>
	c.text("Method Not Allowed", 405, {
		Allow: "POST, OPTIONS",
	}),
);

app.notFound(async (c) => {
	if (
		c.req.path.startsWith("/api/") ||
		c.req.path === "/mcp" ||
		(c.req.path.startsWith("/mcp/") && c.req.path !== "/mcp/authorize")
	) {
		return c.json({ error: { message: "Not Found" } }, 404);
	}
	if (c.env.ASSETS) {
		try {
			const res = await c.env.ASSETS.fetch(c.req.raw);
			if (
				res.status === 404 &&
				["GET", "HEAD"].includes(c.req.method) &&
				!/\.[a-z0-9]{1,8}$/i.test(c.req.path) &&
				!c.req.path.startsWith("/assets/")
			) {
				const url = new URL(c.req.url);
				url.pathname = "/";
				url.search = "";
				const request = new Request(url.toString(), c.req.raw);
				request.headers.delete("If-None-Match");
				request.headers.delete("If-Modified-Since");
				const shell = await c.env.ASSETS.fetch(request);
				return shell.ok ? sitePage(shell, c.req.path) : shell;
			}
			if (res.status === 404 && c.req.path.startsWith("/assets/")) {
				return new Response("Not Found", {
					status: 404,
					headers: {
						"Cache-Control": "no-store",
						"CDN-Cache-Control": "no-store",
					},
				});
			}
			if (res.ok && res.headers.get("Content-Type")?.includes("text/html"))
				return sitePage(res, c.req.path);
			return res;
		} catch {}
	}
	if (c.req.path.startsWith("/assets/")) {
		return c.text("Not Found", 404, {
			"Cache-Control": "no-store",
			"CDN-Cache-Control": "no-store",
		});
	}
	return c.text("Not Found", 404);
});

// ─── MCP-only App (mcp.apple-rag.com) ───────────────────────
const mcpApp = new Hono<HonoAppEnv>();

mcpApp.onError((err, c) => {
	console.error("MCP error:", err instanceof Error ? err.message : String(err));
	return c.json(
		{
			jsonrpc: "2.0",
			id: null,
			error: { code: -32603, message: "Internal server error" },
		},
		500,
	);
});

const mcpOAuthCors = cors({
	origin: "*",
	allowMethods: ["GET", "POST", "OPTIONS"],
	allowHeaders: ["Content-Type", "Authorization", "MCP-Protocol-Version"],
	exposeHeaders: MCP_EXPOSED_HEADERS,
});
const mcpProtocolCors = cors({
	origin: MCP_ALLOWED_ORIGINS,
	allowMethods: ["GET", "POST", "OPTIONS"],
	allowHeaders: MCP_ALLOWED_HEADERS,
	exposeHeaders: MCP_EXPOSED_HEADERS,
});

mcpApp.use("/.well-known/*", mcpOAuthCors);
mcpApp.use("/oauth/*", mcpOAuthCors);
mcpApp.use("/", mcpProtocolCors);
mcpApp.use("/health", mcpProtocolCors);
mcpApp.use("/account", mcpProtocolCors);
mcpApp.use("/manifest", mcpProtocolCors);

mcpApp.get("/.well-known/oauth-protected-resource", (c) =>
	c.json(mcpProtectedResourceMetadata(new URL(c.req.url).origin), 200, {
		"Cache-Control": "public, max-age=3600",
	}),
);

mcpApp.get("/.well-known/oauth-protected-resource/*", (c) =>
	c.json(mcpProtectedResourceMetadata(new URL(c.req.url).origin), 200, {
		"Cache-Control": "public, max-age=3600",
	}),
);

mcpApp.get("/.well-known/oauth-authorization-server", (c) =>
	c.json(mcpAuthorizationServerMetadata(new URL(c.req.url).origin), 200, {
		"Cache-Control": "public, max-age=3600",
	}),
);

mcpApp.route("/oauth", mcpOAuthRoutes);

mcpApp.get("/health", (c) => c.json({ ...HEALTH_STATUS, timestamp: new Date().toISOString() }));

mcpApp.get("/account", (c) => handleAccountRequest(c.req.raw, c.env, c.executionCtx));

mcpApp.get("/manifest", (c) =>
	c.json(SERVER_MANIFEST, 200, { "Cache-Control": "public, max-age=3600" }),
);

mcpApp.get("/.well-known/mcp.json", (c) =>
	c.json(WELL_KNOWN_MCP, 200, { "Cache-Control": "public, max-age=3600" }),
);

mcpApp.post("/", (c) => handleMCPRequest(c));

mcpApp.on(["GET", "DELETE", "PUT", "PATCH", "HEAD"], "/", (c) =>
	c.text("Method Not Allowed", 405, {
		Allow: "POST, OPTIONS",
	}),
);

mcpApp.all("*", (c) =>
	c.json({ error: "MCP endpoint", message: "POST / for protocol, GET /health or /manifest" }, 404),
);

// ─── Router ──────────────────────────────────────────────────
export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		setGlobalAlertUrl(env.TELEGRAM_ALERT_BOT_URL);
		if (new URL(request.url).hostname === MCP_HOSTNAME) {
			return mcpApp.fetch(request, env, ctx);
		}
		return app.fetch(request, env, ctx);
	},

	async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
		setGlobalAlertUrl(env.TELEGRAM_ALERT_BOT_URL);
		if (event.cron === "3-58/5 * * * *") return checkServiceHealth(env, event.scheduledTime);
		if (event.cron === "7 * * * *") {
			configureTelegram({
				default: env.TELEGRAM_DEFAULT_BOT_URL,
				alerts: env.TELEGRAM_ALERT_BOT_URL,
			});
			ctx.waitUntil(reconcileCheckouts(env, event.scheduledTime));
			ctx.waitUntil(runScheduledDigests(env, event.scheduledTime));
			return reconcileBilling(env, event.scheduledTime);
		}
		ctx.waitUntil(
			new CLIAuthorization(env.DB, env.JWT_SECRET, "https://apple-rag.com")
				.cleanup()
				.catch(() => console.error("CLI authorization cleanup failed.")),
		);
		ctx.waitUntil(
			new MCPOAuthService(env.DB, env.JWT_SECRET)
				.cleanup()
				.catch(() => console.error("MCP OAuth cleanup failed.")),
		);
		ctx.waitUntil(maintainUsage(env, event.scheduledTime));
		ctx.waitUntil(runScheduledDigests(env, event.scheduledTime));
		ctx.waitUntil(
			probeOpenProviderCircuits(env, { now: event.scheduledTime }).catch((err) =>
				console.error(
					"Provider circuit probe failed:",
					err instanceof Error ? err.message : String(err),
				),
			),
		);
		await handleScheduled(env);
	},
};
