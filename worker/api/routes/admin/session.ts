import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppEnv } from "../../types/hono";
import { checkIpRateLimit } from "../../utils/ip-rate-limit";
import type { createOpenAPIApp } from "../../utils/openapi";
import { hashString, timingSafeEqual } from "../../utils/security";

const lifetime = 8 * 60 * 60;
const cookie = "__Host-apple-rag-admin";
const options = { path: "/", secure: true, httpOnly: true, sameSite: "Strict" } as const;

// Binding each opaque token to the configured password revokes all sessions on rotation.
function sessionHash(c: Context<AppEnv>, token = getCookie(c, cookie)) {
	return token && token.length === 36 ? hashString(token + c.env.ADMIN_PASSWORD) : null;
}

const unauthorized = {
	success: false,
	error: { code: "UNAUTHORIZED", message: "Admin authentication required." },
};

export function protectAdmin(app: ReturnType<typeof createOpenAPIApp>) {
	app.use("*", async (c, next) => {
		c.header("Cache-Control", "private, no-store");
		const origin = c.req.header("Origin");
		if ((origin || !["GET", "HEAD"].includes(c.req.method)) && origin !== new URL(c.req.url).origin)
			return c.json(
				{ success: false, error: { code: "FORBIDDEN", message: "Same-origin request required." } },
				403,
			);
		if (!c.env.ADMIN_PASSWORD) return c.json(unauthorized, 401);
		await next();
	});

	app.post("/session", async (c) => {
		const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
		if (!(await checkIpRateLimit(c.env.DB, ip, "admin_login", 10)))
			return c.json(
				{ success: false, error: { code: "RATE_LIMITED", message: "Too many attempts." } },
				429,
			);
		const body = await c.req.json().catch(() => null);
		if (
			typeof body?.password !== "string" ||
			!(await timingSafeEqual(body.password, c.env.ADMIN_PASSWORD))
		)
			return c.json(unauthorized, 401);

		const token = crypto.randomUUID();
		const expires_at = Math.floor(Date.now() / 1000) + lifetime;
		const previous = await sessionHash(c);
		const db = c.env.DB;
		const insert = db
			.prepare("INSERT INTO admin_sessions(session_hash,expires_at) VALUES(?,?)")
			.bind(await sessionHash(c, token), expires_at);
		if (previous)
			await db.batch([
				db.prepare("DELETE FROM admin_sessions WHERE session_hash=?").bind(previous),
				insert,
			]);
		else await insert.run();
		setCookie(c, cookie, token, { ...options, maxAge: lifetime });
		return c.json({ success: true, data: { expires_at } });
	});

	app.delete("/session", async (c) => {
		const hash = await sessionHash(c);
		if (hash)
			await c.env.DB.prepare("DELETE FROM admin_sessions WHERE session_hash=?").bind(hash).run();
		deleteCookie(c, cookie, options);
		return c.json({ success: true });
	});

	app.use("*", async (c, next) => {
		const hash = await sessionHash(c);
		if (!hash) return c.json(unauthorized, 401);
		const row = await c.env.DB.prepare(
			"SELECT expires_at FROM admin_sessions WHERE session_hash=? AND expires_at>unixepoch()",
		)
			.bind(hash)
			.first<{ expires_at: number }>();
		if (!row) return c.json(unauthorized, 401);
		c.set("adminExpiresAt", row.expires_at);
		await next();
	});

	app.get("/session", (c) =>
		c.json({ success: true, data: { expires_at: c.get("adminExpiresAt") } }),
	);
}
