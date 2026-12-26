import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { authMiddleware } from "../api/middleware/auth.js";
import type { AppEnv } from "../api/types/hono.js";
import { OAuthError } from "../cli/authorization.js";
import { extractClientInfo } from "../services/request-info.js";
import { optionalExecutionCtx, recordFunnelEvent } from "../shared/funnel.js";
import type { Env } from "../shared/types.js";
import { MCP_OAUTH_ISSUER, MCPOAuthService } from "./mcp-oauth.js";

const noStore = { "Cache-Control": "no-store", Pragma: "no-cache" };

function serviceFromMcpRequest(env: Env, request: Request): MCPOAuthService {
	const origin = new URL(request.url).origin;
	return new MCPOAuthService(env.DB, env.JWT_SECRET, origin);
}

function serviceFromWebRequest(env: Env, request: Request): MCPOAuthService {
	const webOrigin = new URL(request.url).origin;
	return new MCPOAuthService(env.DB, env.JWT_SECRET, MCP_OAUTH_ISSUER, webOrigin);
}

async function parseFormOrJson(request: Request): Promise<Record<string, unknown>> {
	const contentType = request.headers.get("Content-Type") ?? "";
	if (contentType.includes("application/x-www-form-urlencoded")) {
		return Object.fromEntries(new URLSearchParams(await request.text()));
	}
	if (contentType.includes("application/json")) {
		const body = await request.json().catch(() => null);
		if (body && typeof body === "object" && !Array.isArray(body)) {
			return body as Record<string, unknown>;
		}
		throw new OAuthError("invalid_request", "Invalid JSON body.");
	}
	throw new OAuthError("invalid_request", "Use application/x-www-form-urlencoded.");
}

export const mcpOAuthRoutes = new Hono<AppEnv>();
mcpOAuthRoutes.use("*", bodyLimit({ maxSize: 16 * 1024 }));
mcpOAuthRoutes.use("*", async (c, next) => {
	for (const [k, v] of Object.entries(noStore)) c.header(k, v);
	await next();
});
mcpOAuthRoutes.onError((error, c) => {
	const path = new URL(c.req.url).pathname;
	const errCode =
		error instanceof OAuthError
			? error.error
			: error instanceof z.ZodError
				? "zod_invalid_request"
				: "internal";
	console.warn(`[MCP_OAUTH] ${path} failed: ${errCode}`);
	if (path.endsWith("/authorize")) {
		recordFunnelEvent(c.env.DB, optionalExecutionCtx(c), "oauth_authorize_error", "oauth");
	} else if (path.endsWith("/token")) {
		recordFunnelEvent(c.env.DB, optionalExecutionCtx(c), "oauth_token_error", "oauth");
	}
	if (error instanceof OAuthError) {
		return Response.json(
			{ error: error.error, error_description: error.message },
			{ status: error.status, headers: noStore },
		);
	}
	if (error instanceof z.ZodError) {
		return Response.json(
			{ error: "invalid_request", error_description: "Invalid authorization parameters." },
			{ status: 400, headers: noStore },
		);
	}
	console.error("MCP OAuth is temporarily unavailable.");
	return Response.json(
		{
			error: "temporarily_unavailable",
			error_description: "MCP authorization is temporarily unavailable.",
		},
		{ status: 503, headers: noStore },
	);
});

mcpOAuthRoutes.post("/register", async (c) => {
	const service = serviceFromMcpRequest(c.env, c.req.raw);
	await service.rateLimit(extractClientInfo(c.req.raw).ip, "register", 20);
	const body = await c.req.json().catch(() => null);
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new OAuthError("invalid_client_metadata", "Expected a JSON client metadata object.");
	}
	const client = await service.registerClient(body as Record<string, unknown>);
	recordFunnelEvent(c.env.DB, optionalExecutionCtx(c), "oauth_register", "oauth");
	return c.json(client, 201);
});

mcpOAuthRoutes.get("/authorize", async (c) => {
	const service = serviceFromMcpRequest(c.env, c.req.raw);
	await service.rateLimit(extractClientInfo(c.req.raw).ip, "authorize", 30);
	const result = await service.startAuthorize(c.req.query());
	recordFunnelEvent(c.env.DB, optionalExecutionCtx(c), "oauth_authorize_start", "oauth");
	return c.redirect(result.authorization_url, 302);
});

mcpOAuthRoutes.post("/token", async (c) => {
	const service = serviceFromMcpRequest(c.env, c.req.raw);
	await service.rateLimit(extractClientInfo(c.req.raw).ip, "token", 60);
	const input = await parseFormOrJson(c.req.raw);
	const tokens = await service.exchange(input);
	recordFunnelEvent(
		c.env.DB,
		optionalExecutionCtx(c),
		input.grant_type === "refresh_token" ? "oauth_refresh" : "oauth_token_issued",
		"oauth",
	);
	return c.json(tokens);
});

mcpOAuthRoutes.post("/revoke", async (c) => {
	const service = serviceFromMcpRequest(c.env, c.req.raw);
	await service.rateLimit(extractClientInfo(c.req.raw).ip, "revoke", 30);
	const input = await parseFormOrJson(c.req.raw);
	await service.revokeToken(z.string().max(4096).parse(input.token));
	return c.body(null, 200);
});

export function createMCPOAuthManageRoutes() {
	const app = new Hono<AppEnv>();
	app.use("*", bodyLimit({ maxSize: 16 * 1024 }));
	app.use("*", async (c, next) => {
		for (const [k, v] of Object.entries(noStore)) c.header(k, v);
		await next();
	});
	app.use("*", authMiddleware);
	app.onError((error) => {
		if (error instanceof OAuthError) {
			return Response.json(
				{ success: false, error: { code: error.error, message: error.message } },
				{ status: error.status, headers: noStore },
			);
		}
		if (error instanceof z.ZodError) {
			return Response.json(
				{
					success: false,
					error: { code: "INVALID_ARGUMENTS", message: "Invalid authorization parameters." },
				},
				{ status: 400, headers: noStore },
			);
		}
		console.error("MCP OAuth management error.");
		return Response.json(
			{
				success: false,
				error: {
					code: "SERVICE_UNAVAILABLE",
					message: "MCP authorization management is temporarily unavailable.",
				},
			},
			{ status: 503, headers: noStore },
		);
	});

	app.get("/authorization", async (c) => {
		const service = serviceFromWebRequest(c.env, c.req.raw);
		await service.rateLimit(c.get("userId"), "inspect", 20);
		const requestId = z.string().min(10).max(120).parse(c.req.query("request"));
		return c.json({ success: true, data: await service.describe(requestId) });
	});

	app.post("/authorization", async (c) => {
		const service = serviceFromWebRequest(c.env, c.req.raw);
		await service.rateLimit(c.get("userId"), "approve", 10);
		const input = z
			.object({ request: z.string().min(10).max(120), approve: z.boolean() })
			.parse(await c.req.json());
		const decision = await service.decide(c.get("userId"), input.approve, input.request);
		recordFunnelEvent(
			c.env.DB,
			optionalExecutionCtx(c),
			input.approve ? "oauth_approve" : "oauth_deny",
			"oauth",
		);
		return c.json({
			success: true,
			data: decision,
		});
	});

	app.get("/sessions", async (c) => {
		const service = serviceFromWebRequest(c.env, c.req.raw);
		return c.json({ success: true, data: await service.listSessions(c.get("userId")) });
	});

	app.delete("/sessions/:id", async (c) => {
		const service = serviceFromWebRequest(c.env, c.req.raw);
		await service.revokeSession(c.req.param("id"), c.get("userId"));
		return c.json({ success: true });
	});

	return app;
}
