import type postgres from "postgres";
import type { CorpusStats } from "../../shared/corpus-stats";

type Snapshot = Omit<CorpusStats, "embedded_percentage" | "generated_at"> & {
	refreshed_at: Date | string;
};

export async function readCorpusStats(sql: postgres.Sql): Promise<CorpusStats> {
	const [row] = await sql<
		Snapshot[]
	>`SELECT docs_total,videos_total,indexed_docs,indexed_videos,indexed_wwdc,
   readable_pages,indexed_pages,navigation_only_pages,chunks_total,refreshed_at
 FROM corpus_stats_snapshot WHERE id=1 AND indexed_wwdc IS NOT NULL`;
	if (!row) throw Error("Missing corpus statistics snapshot");
	const { refreshed_at, ...counts } = row;
	return {
		...counts,
		embedded_percentage: counts.readable_pages
			? Math.floor((1000 * counts.indexed_pages) / counts.readable_pages) / 10
			: null,
		generated_at: new Date(refreshed_at).toISOString(),
	};
}
