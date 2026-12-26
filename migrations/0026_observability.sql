-- Counts contain no visitor identifiers. Legacy daily totals are never interpolated.
CREATE TABLE funnel_buckets (
    starts_at INTEGER NOT NULL,
    minutes INTEGER NOT NULL CHECK(minutes IN (1,1440)),
    event TEXT NOT NULL,
    channel TEXT NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY(starts_at,minutes,event,channel)
) WITHOUT ROWID;

CREATE TABLE service_health (
    service TEXT PRIMARY KEY,
    checked_at INTEGER NOT NULL,
    payload TEXT NOT NULL CHECK(json_valid(payload))
) WITHOUT ROWID;

CREATE INDEX idx_fetch_followup ON fetch_logs(visitor_key,channel,created_at)
WHERE outcome IN ('success','degraded');
