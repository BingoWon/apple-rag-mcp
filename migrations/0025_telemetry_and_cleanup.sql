-- Remove unused legacy SiliconFlow key storage table
DROP TABLE IF EXISTS siliconflow_api_keys;

-- Persist search cache hits, top-1 relevance score, and compact per-stage timing
ALTER TABLE search_logs ADD COLUMN cache_hit INTEGER NOT NULL DEFAULT 0;
ALTER TABLE search_logs ADD COLUMN top1_score REAL;
ALTER TABLE search_logs ADD COLUMN timing_ms TEXT;

-- Persist browse cache hits and per-stage timing for browse & fetch
ALTER TABLE browse_logs ADD COLUMN cache_hit INTEGER NOT NULL DEFAULT 0;
ALTER TABLE browse_logs ADD COLUMN timing_ms TEXT;
ALTER TABLE fetch_logs ADD COLUMN timing_ms TEXT;

-- Privacy-first, zero-PII daily funnel aggregation (day in UTC+8)
CREATE TABLE IF NOT EXISTS funnel_daily (
	day TEXT NOT NULL,
	event TEXT NOT NULL,
	channel TEXT NOT NULL DEFAULT 'web',
	count INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, event, channel)
) WITHOUT ROWID;
