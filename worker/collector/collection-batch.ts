import type postgres from "postgres";
import type { DetectedDocChange } from "./change-detector";
import type { SubtitleProgress } from "./hls-subtitles";
import type { DatabaseRecord } from "./types";

type Failure =
	| "missing_subtitles"
	| "too_large"
	| "access_denied"
	| "missing_json"
	| "unsupported"
	| "empty_content"
	| "embedding"
	| "transient";
export function classifyFailure(reason: string): Failure {
	if (reason === "Response exceeds the content size limit.") return "too_large";
	if (/^HTTP (401|403|451)\b/.test(reason)) return "access_denied";
	if (/^(NO_SUBTITLES|EMPTY_TRANSCRIPT):/.test(reason)) return "missing_subtitles";
	if (reason.startsWith("DOCUMENT_JSON_UNAVAILABLE:")) return "missing_json";
	if (reason.startsWith("UNSUPPORTED_DOCUMENT:")) return "unsupported";
	if (reason === "No usable replacement content") return "empty_content";
	return "transient";
}
interface IndexedChunk {
	title: string | null;
	content: string;
	embedding: number[];
	chunk_index: number;
	total_chunks: number;
}
export type Observation = { record: DatabaseRecord } & (
	| { kind: "subtitles"; progress: SubtitleProgress }
	| { kind: "not_modified" }
	| { kind: "redirect"; target: string }
	| { kind: "failed"; failure: Failure }
	| { kind: "removed"; event: DetectedDocChange | null }
	| {
			kind: "document";
			title: string | null;
			content: string;
			raw: string | null;
			etag: string | null;
			modified: Date | null;
			event: DetectedDocChange | null;
			chunks: IndexedChunk[] | null;
	  }
);
export interface CollectionBatch {
	source: "sweep" | "radar";
	startedAt: Date;
	discovered: number;
	observations: Observation[];
}

function revisitMinutes(
	item: Observation,
	source: CollectionBatch["source"],
	pending: boolean,
): number | null {
	if (item.kind === "subtitles") return 1;
	if (item.kind === "redirect" && !pending) return 30 * 1440;
	if (
		item.kind === "failed" &&
		["missing_subtitles", "too_large", "unsupported"].includes(item.failure)
	)
		return 30 * 1440;
	if (
		item.kind === "failed" &&
		(item.failure === "missing_json" || item.failure === "access_denied")
	)
		return 7 * 1440;
	if (item.kind === "failed" || pending) {
		const delays = [15, 60, 360, 1440, 7 * 1440];
		return delays[Math.min(item.record.check_failures, delays.length - 1)];
	}
	// Recheck high-impact changes once, then return stable pages to the regular queue.
	if (source === "sweep" && item.kind === "document" && item.event?.significance === "high")
		return 1440;
	return null;
}

// Only retire the previous index when an indexed destination is available.
// Resolve a navigation-only intermediate to its existing canonical document.
async function saveRedirects(
	sql: postgres.TransactionSql,
	redirects: Extract<Observation, { kind: "redirect" }>[],
) {
	if (!redirects.length) return new Set<string>();
	const saved = await sql<{ url: string }[]>`INSERT INTO doc_redirects(url,target)
		SELECT r.url,CASE WHEN octet_length(p.content)>0 THEN p.url ELSE d.canonical_url END
		FROM unnest(${redirects.map((o) => o.record.url)}::text[],${redirects.map((o) => o.target)}::text[]) r(url,target)
		JOIN pages p ON p.url LIKE 'https://developer.apple.com/%' AND lower(p.url)=r.target
		LEFT JOIN resolved_doc_redirects d ON d.url=p.url
		WHERE p.url<>r.url AND (
			(octet_length(p.content)>0 AND EXISTS (SELECT FROM chunks c WHERE c.url=p.url AND c.embedding IS NOT NULL))
			OR (coalesce(octet_length(p.content),0)=0 AND d.canonical_url<>r.url)
		)
		ON CONFLICT(url) DO UPDATE SET target=excluded.target RETURNING url`;
	if (!saved.length) return new Set<string>();
	// The final graph includes the entire batch. Cycles never become active.
	const resolved = await sql<
		{ url: string }[]
	>`SELECT url FROM resolved_doc_redirects WHERE url=ANY(${saved.map((r) => r.url)}::text[])`;
	return new Set(resolved.map((r) => r.url));
}

export async function saveObservations(sql: postgres.TransactionSql, batch: CollectionBatch) {
	const { observations, source } = batch;
	const locked = await sql<{ id: string; url: string }[]>`SELECT p.id,p.url FROM pages p
		JOIN unnest(${observations.map((o) => o.record.id)}::uuid[],${observations.map((o) => o.record.collect_count)}::int[]) AS claims(id,generation)
		ON p.id=claims.id AND p.collect_count=claims.generation ORDER BY p.id FOR UPDATE OF p`;
	const current = new Map(locked.map((row) => [row.id, row.url]));
	const applied = observations.filter((o) => current.get(o.record.id) === o.record.url);
	const docs = applied.filter((o) => o.kind === "document");
	const replaced = docs.filter((o) => o.chunks !== null);
	const removed = applied.filter((o) => o.kind === "removed");
	const reset = [...removed, ...replaced].map((o) => o.record.url);
	if (reset.length) await sql`DELETE FROM chunks WHERE url=ANY(${reset}::text[])`;
	if (removed.length) {
		const deleted =
			await sql`DELETE FROM pages WHERE id=ANY(${removed.map((o) => o.record.id)}::uuid[]) RETURNING id`;
		if (deleted.length !== removed.length) throw Error("Incomplete page removal");
	}

	const chunks = replaced.flatMap((o) =>
		o.chunks!.map((c) => ({
			url: o.record.url,
			title: c.title,
			content: c.content,
			chunk_index: c.chunk_index,
			total_chunks: c.total_chunks,
			embedding: "[" + c.embedding.join(",") + "]",
		})),
	);
	for (let i = 0; i < chunks.length; i += 64)
		await sql`INSERT INTO chunks ${sql(chunks.slice(i, i + 64))}`;

	if (docs.length) {
		const content = docs.map((d) => ({
			id: d.record.id,
			title: d.title,
			content: d.content,
			raw: d.raw,
			etag: d.etag,
			modified: d.modified,
			replaced: d.chunks !== null,
		}));
		await sql`WITH independent AS (DELETE FROM doc_redirects WHERE url=ANY(${docs.map((o) => o.record.url)}::text[]))
			UPDATE pages p SET
			title=d.title,content=d.content,raw_json=d.raw::jsonb,http_etag=d.etag,source_modified_at=d.modified,
			updated_at=CASE WHEN d.replaced OR (p.raw_json IS DISTINCT FROM d.raw::jsonb AND p.raw_json IS DISTINCT FROM to_jsonb(d.raw))
				THEN now() ELSE p.updated_at END
			FROM jsonb_to_recordset(${JSON.stringify(content)}::text::jsonb)
			 AS d(id uuid,title text,content text,raw text,etag text,modified timestamptz,replaced boolean)
			WHERE p.id=d.id AND (d.replaced OR p.http_etag IS DISTINCT FROM d.etag OR p.source_modified_at IS DISTINCT FROM d.modified
				OR (p.raw_json IS DISTINCT FROM d.raw::jsonb AND p.raw_json IS DISTINCT FROM to_jsonb(d.raw)))`;
	}

	const redirects = applied.filter((o) => o.kind === "redirect");
	const verified = await saveRedirects(sql, redirects);
	const checks = applied
		.filter((o) => o.kind !== "removed")
		.map((o) => {
			const pending = o.kind === "redirect" && !verified.has(o.record.url);
			return {
				id: o.record.id,
				error: o.kind === "failed" ? o.failure : pending ? "redirect_pending" : null,
				redirect: o.kind === "redirect",
				progress: o.kind === "subtitles" ? o.progress : null,
				minutes: revisitMinutes(o, source, pending),
			};
		});
	if (checks.length) {
		const rows = await sql`UPDATE pages p SET
			check_failures=CASE WHEN d.error IS NULL THEN 0 ELSE p.check_failures+1 END,
			check_error=d.error,
			http_etag=CASE WHEN d.redirect THEN NULL ELSE p.http_etag END,
 subtitle_progress=CASE WHEN d.error IN ('transient','embedding') THEN p.subtitle_progress ELSE d.progress END,
 last_checked_at=CASE WHEN d.error IS NULL AND d.progress IS NULL THEN now() ELSE p.last_checked_at END,
			next_check_at=now()+d.minutes*interval '1 minute'
			FROM jsonb_to_recordset(${JSON.stringify(checks)}::text::jsonb) AS d(id uuid,error text,redirect boolean,progress jsonb,minutes int)
			WHERE p.id=d.id RETURNING p.id`;
		if (rows.length !== checks.length) throw Error("Incomplete page observation");
	}

	const changes = applied.flatMap((o) => ("event" in o && o.event ? [o.event] : []));
	if (changes.length) {
		const events = await sql`INSERT INTO doc_change_events
			(url,framework,title,symbol_kind,change_kind,significance,sweep_source,summary,change_flags,diff_snippet,source_modified_at)
			SELECT * FROM jsonb_to_recordset(${JSON.stringify(changes)}::text::jsonb) AS e(
				url text,framework text,title text,symbol_kind text,change_kind text,significance text,sweep_source text,
				summary text,change_flags jsonb,diff_snippet text,source_modified_at timestamptz)`;
		if (events.count !== changes.length) throw Error("Incomplete change history");
	}
	const notModified = applied.filter((o) => o.kind === "not_modified").length;
	return {
		changedUrls: replaced
			.filter((o) => o.record.content && o.record.content !== o.content)
			.map((o) => o.record.url),
		summary: {
			claimed: observations.length,
			notModified,
			updated: replaced.length,
			unchanged: docs.length - replaced.length + notModified + verified.size,
			failed: checks.filter((row) => row.error !== null).length,
			deleted: removed.length,
			stale: observations.length - applied.length,
			totalChunks: chunks.length,
			eventsRecorded: changes.length,
		},
	};
}
