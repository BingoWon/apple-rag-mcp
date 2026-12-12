import { jwtVerify, SignJWT } from "jose";
import type postgres from "postgres";
import { z } from "zod";
import {
	DIFF_PREVIEW_LIMIT,
	DOC_CHANGE_KINDS,
	type DocChangeEventItem,
	type UpdatesFeedResponse,
} from "../../shared/doc-updates";
import { hashString } from "../api/utils/security";

export const feedQuery = z.object({
	framework: z.string().trim().max(200).optional(),
	kind: z.enum(DOC_CHANGE_KINDS).optional(),
	significance: z.enum(["important", "all", "high", "medium", "low"]).default("important"),
	days: z.coerce.number().int().min(1).max(90).default(30),
	q: z.string().trim().max(120).optional(),
	limit: z.coerce.number().int().min(1).max(50).default(25),
	cursor: z.string().min(1).max(1024).optional(),
	offset: z.never().optional(),
});

const cursorSchema = z.object({
	since: z.iso.datetime(),
	before: z.iso.datetime(),
	id: z.number().int().positive(),
	ceiling: z.number().int().positive(),
	total: z.number().int().positive(),
});

export class InvalidFeedCursor extends Error {}

export async function loadUpdateFeed(
	sql: postgres.Sql,
	params: z.infer<typeof feedQuery>,
	secret: string,
): Promise<UpdatesFeedResponse> {
	const { cursor, limit, ...filters } = params;
	const key = new TextEncoder().encode("updates-feed:" + secret);
	const audience = await hashString(JSON.stringify(filters));
	const after = cursor
		? await jwtVerify(cursor, key, { algorithms: ["HS256"], audience })
				.then(({ payload }) => cursorSchema.parse(payload))
				.catch(() => {
					throw new InvalidFeedCursor();
				})
		: null;
	const since = after?.since ?? new Date(Date.now() - filters.days * 86_400_000).toISOString();
	const significance = filters.significance;
	const pattern = filters.q ? "%" + filters.q.replace(/[!%_]/g, "!$&") + "%" : null;

	// Count only the first page. Preserve PostgreSQL microseconds, even when
	// hundreds of events share a millisecond or arrive during pagination.
	type Row = DocChangeEventItem & { stamp: string; total: number; ceiling: number };
	const rows = await sql<Row[]>`
		WITH slice AS (
			SELECT id,detected_at,
			  ${after ? sql`${after.total}::int AS total,${after.ceiling}::int AS ceiling` : sql`count(*) OVER()::int AS total,max(id) OVER()::int AS ceiling`}
			FROM doc_change_events
			WHERE detected_at >= ${since}::text::timestamptz
				${after ? sql`AND id <= ${after.ceiling} AND (detected_at,id) < (${after.before}::text::timestamptz,${after.id})` : sql``}
				${significance === "all" ? sql`` : significance === "important" ? sql`AND significance IN ('high','medium')` : sql`AND significance=${significance}`}
				${filters.framework ? sql`AND framework=${filters.framework}` : sql``}
				${filters.kind ? sql`AND change_kind=${filters.kind}` : sql``}
				${
					pattern
						? sql`AND (title ILIKE ${pattern} ESCAPE '!' OR framework ILIKE ${pattern} ESCAPE '!'
				OR summary ILIKE ${pattern} ESCAPE '!' OR url ILIKE ${pattern} ESCAPE '!')`
						: sql``
				}
			ORDER BY detected_at DESC,id DESC LIMIT ${limit + 1}
		)
		SELECT e.id::int,e.url,e.framework,e.title,e.symbol_kind,e.change_kind,e.significance,e.sweep_source,
			e.summary,e.change_flags,left(e.diff_snippet,${DIFF_PREVIEW_LIMIT}) diff_snippet,e.source_modified_at,e.detected_at,s.total,s.ceiling,
			to_char(e.detected_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') stamp
		FROM slice s JOIN doc_change_events e ON e.id=s.id ORDER BY e.detected_at DESC,e.id DESC`;
	const total = after?.total ?? rows[0]?.total ?? 0;
	const last = rows[limit - 1];
	const next_cursor =
		rows.length > limit && last
			? await new SignJWT({ since, before: last.stamp, id: last.id, ceiling: last.ceiling, total })
					.setProtectedHeader({ alg: "HS256" })
					.setAudience(audience)
					.setExpirationTime("24h")
					.sign(key)
			: null;
	const events = rows
		.slice(0, limit)
		.map(({ stamp: _, ceiling: __, total: ___, ...event }) => event);
	return { events, total, next_cursor };
}
