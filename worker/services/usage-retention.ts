import { notProbeSql } from "../../shared/probe-filter";
import { TOOL_KINDS, type ToolKind } from "../../shared/tool-activity";
import type { Env } from "../shared/types";
import { attributedCalls } from "./client-attribution";

const encoder = new TextEncoder();
const RETENTION_MS = 90 * 86_400_000;
const BATCH_SIZE = 750;

function metricKey(secret: string) {
	return crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
}

export async function visitorKey(secret: string | CryptoKey, id: string) {
	// Member IDs are random UUIDs. The irreversible tag must outlive signing-key
	// rotation so account deletion always finds previous days. An anonymous ID
	// contains an IP address and must be keyed to prevent dictionary lookup.
	const anonymous = id.startsWith("anon_");
	const input = encoder.encode("usage-visitor-v1\0" + id);
	const digest = anonymous
		? await crypto.subtle.sign(
				"HMAC",
				typeof secret === "string" ? await metricKey(secret) : secret,
				input,
			)
		: await crypto.subtle.digest("SHA-256", input);
	const prefix = anonymous ? "anon_" : "member_";
	return (
		prefix +
		Array.from(new Uint8Array(digest, 0, 16), (b) => b.toString(16).padStart(2, "0")).join("")
	);
}

// Key untagged records together across all tools, so a visitor spanning the
// retention boundary is counted once. The partial indexes are normally empty.
async function keyVisitors(db: D1Database, secret: string) {
	const unkeyed = TOOL_KINDS.map(
		(tool) => `SELECT user_id FROM ${tool}_logs WHERE visitor_key IS NULL`,
	).join(" UNION ");
	const { results } = await db.prepare(unkeyed + " LIMIT 200").all<{ user_id: string }>();
	if (!results.length) return false;
	const key = await metricKey(secret);
	const keys = await Promise.all(
		results.map(async ({ user_id }) => [user_id, await visitorKey(key, user_id)]),
	);
	const batch = JSON.stringify(Object.fromEntries(keys));
	await db.batch(
		TOOL_KINDS.map((tool) =>
			db
				.prepare(`UPDATE ${tool}_logs SET visitor_key=k.value
	FROM json_each(?) k WHERE visitor_key IS NULL AND user_id=k.key`)
				.bind(batch),
		),
	);
	return results.length === 200;
}

async function rollUp(db: D1Database, tool: ToolKind, cutoff: string) {
	const table = tool + "_logs";
	const targets = `SELECT id FROM ${table} WHERE julianday(created_at) < julianday(?) AND visitor_key IS NOT NULL
 ORDER BY julianday(created_at),id LIMIT ${BATCH_SIZE}`;
	const sql =
		attributedCalls(`SELECT '${tool}' tool,channel,user_id,visitor_key,outcome,status_code,created_at,
 lower(trim(coalesce(client_name,''))) ua,client_version,reported_client, NOT ${notProbeSql(`${tool}_logs`)} AS is_probe FROM ${table} WHERE id IN (${targets})`);
	// UTC instant at the start of the Singapore calendar day.
	const day = "strftime('%Y-%m-%dT%H:%M:%fZ',created_at,'+8 hours','start of day','-8 hours')";
	// D1 runs the batch as one transaction. All three statements select the
	// same immutable set, and even a lost acknowledgement cannot double count it.
	const [, , deleted] = await db.batch([
		db
			.prepare(`${sql} INSERT INTO usage_daily
		SELECT ${day},tool,channel,outcome,family,coalesce(environment,''),coalesce(version_label,''),coalesce(version,''),
		count(*),count(*) FILTER(WHERE status_code BETWEEN 200 AND 299),count(*) FILTER(WHERE status_code=429),
		count(*) FILTER(WHERE user_id NOT GLOB 'anon_*' AND EXISTS(SELECT 1 FROM users WHERE users.id=attributed.user_id))
		FROM attributed GROUP BY 1,2,3,4,5,6,7,8
		ON CONFLICT DO UPDATE SET calls=calls+excluded.calls,ok=ok+excluded.ok,
		limited=limited+excluded.limited,account_calls=account_calls+excluded.account_calls`)
			.bind(cutoff),
		db
			.prepare(`${sql} INSERT OR IGNORE INTO usage_visitors
		SELECT DISTINCT ${day},visitor_key,CASE WHEN user_id GLOB 'anon_*' THEN '' ELSE channel END,
		 CASE WHEN user_id GLOB 'anon_*' AND family!='probe' THEN '' ELSE family END FROM attributed
		WHERE user_id GLOB 'anon_*' OR EXISTS(SELECT 1 FROM users WHERE users.id=attributed.user_id)`)
			.bind(cutoff),
		db.prepare(`DELETE FROM ${table} WHERE id IN (${targets})`).bind(cutoff),
	]);
	return deleted.meta.changes;
}

export async function maintainUsage(env: Pick<Env, "DB" | "JWT_SECRET">, now: number) {
	const db = env.DB;
	const cutoff = new Date(now - RETENTION_MS).toISOString();
	for (let i = 0; i < 3; i++) {
		if (!(await keyVisitors(db, env.JWT_SECRET))) break;
		if (i === 2) return;
	}
	// The expression indexes on (julianday(created_at), id) serve both
	// the availability probe and the bounded, ordered archive.
	const due = await db
		.prepare(
			TOOL_KINDS.map(
				(tool) =>
					`SELECT '${tool}' tool WHERE EXISTS (SELECT 1 FROM ${tool}_logs WHERE julianday(created_at)<julianday(?))`,
			).join(" UNION ALL "),
		)
		.bind(...TOOL_KINDS.map(() => cutoff))
		.all<{ tool: ToolKind }>();
	for (const { tool } of due.results) {
		for (let i = 0; i < 4; i++) {
			if ((await rollUp(db, tool, cutoff)) < BATCH_SIZE) break;
		}
	}
	await db
		.prepare(
			"UPDATE model_usage_events SET request_id=NULL WHERE id IN (SELECT id FROM model_usage_events WHERE created_at<? AND request_id IS NOT NULL LIMIT 1000)",
		)
		.bind(cutoff)
		.run();
}
