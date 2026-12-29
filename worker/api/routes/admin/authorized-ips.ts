import { invalidateAuthorizedIpCache } from "../../../services/ip-authentication";
import { optionalExecutionCtx } from "../../../shared/funnel";
import { logger } from "../../utils/logger.js";
import { createOpenAPIApp } from "../../utils/openapi";
import { parsePagination } from "../../utils/pagination";
import { withAdminUsers } from "./user-identity";

const app = createOpenAPIApp();

/**
 * GET /admin/authorized-ips
 * Get authorized IP addresses with pagination
 */
app.get("/", async (c) => {
	try {
		// Parse pagination parameters
		const { limit, offset } = parsePagination(c.req.query("limit"), c.req.query("offset"));

		// Get total count
		const countResult = await c.env.DB.prepare(
			"SELECT COUNT(*) as total FROM user_authorized_ips",
		).first();

		const total = Number(countResult?.total) || 0;

		// Get paginated authorized IPs
		const query = `
      SELECT
        ai.id,
        ai.user_id,
        ai.name,
        ai.ip_address,
        ai.created_at,
        ai.updated_at,
        ai.last_used_at as last_used
      FROM user_authorized_ips ai
      ORDER BY julianday(ai.created_at) DESC, ai.id DESC
      LIMIT ? OFFSET ?
    `;

		const result = await c.env.DB.prepare(query).bind(limit, offset).all();

		return c.json({
			success: true,
			data: {
				ips: await withAdminUsers(c.env.DB, result.results || []),
				total,
				limit,
				offset,
				hasMore: offset + limit < total,
			},
		});
	} catch (error) {
		await logger.error(
			`Error fetching admin authorized IPs: ${error instanceof Error ? error.message : String(error)}`,
		);
		return c.json(
			{
				success: false,
				error: {
					message: "Failed to fetch authorized IPs",
				},
			},
			500,
		);
	}
});

/**
 * DELETE /admin/authorized-ips/:id
 * Delete an authorized IP address (admin override)
 */
app.delete("/:id", async (c) => {
	try {
		const id = c.req.param("id");

		// Check if the IP exists
		const existingIP = await c.env.DB.prepare("SELECT * FROM user_authorized_ips WHERE id = ?")
			.bind(id)
			.first();

		if (!existingIP) {
			return c.json(
				{
					success: false,
					error: {
						message: "Authorized IP not found",
					},
				},
				404,
			);
		}

		// Delete the IP
		const result = await c.env.DB.prepare("DELETE FROM user_authorized_ips WHERE id = ?")
			.bind(id)
			.run();

		if (result.meta?.changes === 0) {
			return c.json(
				{
					success: false,
					error: {
						message: "Authorized IP not found",
					},
				},
				404,
			);
		}
		await invalidateAuthorizedIpCache(
			typeof existingIP.ip_address === "string" ? existingIP.ip_address : undefined,
			optionalExecutionCtx(c),
		);

		return c.json({
			success: true,
			data: {
				message: "Authorized IP deleted successfully",
			},
		});
	} catch (error) {
		await logger.error(
			`Error deleting authorized IP: ${error instanceof Error ? error.message : String(error)}`,
		);
		return c.json(
			{
				success: false,
				error: {
					message: "Failed to delete authorized IP",
				},
			},
			500,
		);
	}
});

/**
 * GET /admin/authorized-ips/stats
 * Get authorized IPs statistics
 */
app.get("/stats", async (c) => {
	try {
		const totalIPs = (await c.env.DB.prepare(
			"SELECT COUNT(*) as count FROM user_authorized_ips",
		).first()) as { count: number };

		const totalUsers = (await c.env.DB.prepare(
			"SELECT COUNT(DISTINCT user_id) as count FROM user_authorized_ips",
		).first()) as { count: number };

		const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
		const recentlyUsed = (await c.env.DB.prepare(
			"SELECT COUNT(*) as count FROM user_authorized_ips WHERE last_used_at > ?",
		)
			.bind(sevenDaysAgo)
			.first()) as { count: number };

		return c.json({
			success: true,
			data: {
				totalIPs: totalIPs?.count || 0,
				totalUsers: totalUsers?.count || 0,
				recentlyUsed: recentlyUsed?.count || 0,
			},
		});
	} catch (error) {
		await logger.error(
			`Error fetching authorized IPs stats: ${error instanceof Error ? error.message : String(error)}`,
		);
		return c.json(
			{
				success: false,
				error: {
					message: "Failed to fetch authorized IPs statistics",
				},
			},
			500,
		);
	}
});

export default app;
