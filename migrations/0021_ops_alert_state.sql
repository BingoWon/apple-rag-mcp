CREATE TABLE IF NOT EXISTS ops_alert_state (
	key TEXT PRIMARY KEY,
	status TEXT NOT NULL,
	first_failed_at INTEGER NOT NULL,
	last_alert_at INTEGER NOT NULL,
	failure_count INTEGER NOT NULL DEFAULT 1,
	last_error TEXT
);
