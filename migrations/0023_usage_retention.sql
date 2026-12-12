ALTER TABLE search_logs ADD COLUMN visitor_key TEXT;
ALTER TABLE browse_logs ADD COLUMN visitor_key TEXT;
ALTER TABLE fetch_logs ADD COLUMN visitor_key TEXT;
CREATE INDEX search_unkeyed ON search_logs(user_id) WHERE visitor_key IS NULL;
CREATE INDEX browse_unkeyed ON browse_logs(user_id) WHERE visitor_key IS NULL;
CREATE INDEX fetch_unkeyed ON fetch_logs(user_id) WHERE visitor_key IS NULL;

-- Daily totals never include queries, URLs, IPs, identifiers or raw user agents.
CREATE TABLE usage_daily (
    day TEXT NOT NULL,
    tool TEXT NOT NULL,
    channel TEXT NOT NULL,
    outcome TEXT NOT NULL,
    family TEXT NOT NULL,
    environment TEXT NOT NULL,
    version_label TEXT NOT NULL,
    version TEXT NOT NULL,
    calls INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    limited INTEGER NOT NULL,
    account_calls INTEGER NOT NULL,
    PRIMARY KEY(day,tool,channel,outcome,family,environment,version_label,version)
) WITHOUT ROWID;

-- Keep distinct-count keys separate from calls. Only members need per-client counts.
CREATE TABLE usage_visitors (
    day TEXT NOT NULL,
    visitor_key TEXT NOT NULL,
    channel TEXT NOT NULL,
    family TEXT NOT NULL,
    PRIMARY KEY(day,visitor_key,channel,family)
) WITHOUT ROWID;
CREATE INDEX usage_visitors_first ON usage_visitors(visitor_key,day);

CREATE VIEW usage_activity AS
    SELECT coalesce(visitor_key, user_id) AS user_id,created_at FROM search_logs
    UNION ALL SELECT coalesce(visitor_key,user_id),created_at FROM browse_logs
    UNION ALL SELECT coalesce(visitor_key,user_id),created_at FROM fetch_logs
    UNION ALL SELECT visitor_key,day FROM usage_visitors;

CREATE TRIGGER erase_account_activity BEFORE DELETE ON users BEGIN
    DELETE FROM search_logs WHERE user_id=OLD.id;
    DELETE FROM browse_logs WHERE user_id=OLD.id;
    DELETE FROM fetch_logs WHERE user_id=OLD.id;
    DELETE FROM usage_counters WHERE identifier=OLD.id;
    DELETE FROM quota_reservations WHERE identifier=OLD.id;
    UPDATE fulfilled_passes SET user_id=NULL WHERE user_id=OLD.id;
    DELETE FROM contact_messages WHERE user_id=OLD.id;
END;
