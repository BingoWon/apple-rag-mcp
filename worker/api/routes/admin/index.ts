/**
 * Admin API Routes
 * Password-protected administrative access and statistics.
 */

import { z } from "zod";
import { handleScheduled } from "../../../collector/handler.js";
import { closedWindow } from "../../../services/digest-window";
import { generateDocDigest } from "../../../services/doc-digest";
import { openReportDatabase } from "../../../shared/postgres-client";
import {
	type CircuitProviderId,
	clearProviderCircuit,
	listOpenProviderCircuits,
	probeOpenProviderCircuits,
} from "../../../shared/provider-circuit.js";
import { logger } from "../../utils/logger.js";
import { createOpenAPIApp } from "../../utils/openapi";
import authorizedIPsAdmin from "./authorized-ips";
import clientsAdmin from "./clients";
import contactMessagesAdmin from "./contact-messages";
import fetchLogsAdmin from "./fetch-logs";
import mcpTokensAdmin from "./mcp-tokens";
import { resultLogs } from "./result-logs";
import { protectAdmin } from "./session";
import statsAdmin from "./stats";
import userSubscriptionsAdmin from "./user-subscriptions";
import usersAdmin from "./users";

const app = createOpenAPIApp();
protectAdmin(app);

// Mount admin routes
app.route("/users", usersAdmin);
app.route("/stats", statsAdmin);
app.route("/clients", clientsAdmin);
app.route("/mcp-tokens", mcpTokensAdmin);
app.route("/authorized-ips", authorizedIPsAdmin);
app.route("/search-logs", resultLogs("search"));
app.route("/browse-logs", resultLogs("browse"));
app.route("/fetch-logs", fetchLogsAdmin);
app.route("/user-subscriptions", userSubscriptionsAdmin);
app.route("/contact-messages", contactMessagesAdmin);

app.post("/collector/trigger", async (c) => {
	try {
		await handleScheduled(c.env);
		return c.json({ success: true, data: { message: "Processing completed" } });
	} catch (error) {
		await logger.error(
			`Collector trigger failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		return c.json(
			{ success: false, error: { code: "INTERNAL_ERROR", message: "Processing failed" } },
			500,
		);
	}
});

const digestRequest = z.strictObject({
	period_type: z.enum(["daily", "weekly"]),
	period_key: z.string().optional(),
	force: z.boolean().default(false),
});
app.post("/updates/generate-digest", async (c) => {
	const body = digestRequest.safeParse(await c.req.json().catch(() => null));
	if (!body.success)
		return c.json(
			{
				success: false,
				error: { code: "INVALID_REQUEST", message: "Select a daily or weekly period." },
			},
			400,
		);
	let period: ReturnType<typeof closedWindow>;
	try {
		period = closedWindow(body.data.period_type, Date.now(), body.data.period_key);
	} catch {
		return c.json(
			{
				success: false,
				error: { code: "INVALID_PERIOD", message: "Select a completed UTC period." },
			},
			400,
		);
	}
	const sql = openReportDatabase(c.env, "digest");
	try {
		const digest = await generateDocDigest(c.env, sql, period, body.data.force);
		if (!digest)
			return c.json(
				{
					success: false,
					error: { code: "DIGEST_EXISTS", message: "Digest already generated or in progress." },
				},
				409,
			);
		return c.json({ success: true, data: digest });
	} catch (error) {
		await logger.error(
			`Admin digest generation failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		return c.json(
			{ success: false, error: { code: "INTERNAL_ERROR", message: "Digest generation failed" } },
			500,
		);
	} finally {
		await sql.end().catch(() => {});
	}
});

app.get("/circuits", async (c) => {
	const open = await listOpenProviderCircuits(c.env.DB);
	return c.json({ success: true, data: { open } });
});

const circuitActionSchema = z.strictObject({
	provider: z
		.enum([
			"embedding:DeepInfra",
			"embedding:SiliconFlow",
			"rerank:typesafe",
			"rerank:zenmux",
			"rerank:microsoft",
			"rerank:deepinfra",
			"fetch:firecrawl",
		])
		.optional(),
	action: z.enum(["probe", "reset"]).default("probe"),
});

app.post("/circuits/probe", async (c) => {
	const raw = await c.req.json().catch(() => ({}));
	const parsed = circuitActionSchema.safeParse(raw ?? {});
	if (!parsed.success) {
		return c.json(
			{ success: false, error: { code: "INVALID_REQUEST", message: "Invalid circuit action." } },
			400,
		);
	}
	if (parsed.data.action === "reset") {
		if (!parsed.data.provider) {
			return c.json(
				{
					success: false,
					error: { code: "INVALID_REQUEST", message: "Specify provider to reset." },
				},
				400,
			);
		}
		await clearProviderCircuit(c.env.DB, parsed.data.provider as CircuitProviderId);
		return c.json({
			success: true,
			data: { action: "reset", provider: parsed.data.provider },
		});
	}
	const results = await probeOpenProviderCircuits(c.env, {
		force: true,
		provider: parsed.data.provider as CircuitProviderId | undefined,
	});
	return c.json({ success: true, data: { results } });
});

export default app;
