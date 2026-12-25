import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { PUBLIC_FUNNEL_EVENTS } from "../../../shared/funnel-events.js";
import { optionalExecutionCtx, recordFunnelEvent } from "../../shared/funnel.js";
import type { AppEnv } from "../types/hono.js";

const BOT_UA = /bot|crawler|spider|headless|lighthouse|pingdom|uptime/i;
const eventSchema = z.strictObject({
	event: z.enum(PUBLIC_FUNNEL_EVENTS),
});

const eventsRoutes = new Hono<AppEnv>();
eventsRoutes.use("*", bodyLimit({ maxSize: 512 }));

eventsRoutes.post("/", async (c) => {
	const ua = c.req.header("User-Agent") ?? "";
	if (BOT_UA.test(ua)) return c.body(null, 204);
	const raw = await c.req.json().catch(() => null);
	const parsed = eventSchema.safeParse(raw);
	if (!parsed.success) return c.body(null, 400);
	recordFunnelEvent(c.env.DB, optionalExecutionCtx(c), parsed.data.event, "web");
	return c.body(null, 204);
});

export default eventsRoutes;
