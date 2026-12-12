export interface CorpusStats {
	docs_total: number;
	videos_total: number;
	indexed_docs: number;
	indexed_videos: number;
	indexed_wwdc: number;
	chunks_total: number;
	readable_pages: number;
	indexed_pages: number;
	navigation_only_pages: number;
	embedded_percentage: number | null;
	generated_at: string;
}
