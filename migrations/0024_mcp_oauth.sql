CREATE TABLE mcp_oauth_clients (
	client_id TEXT PRIMARY KEY,
	client_name TEXT NOT NULL,
	redirect_uris TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX idx_mcp_oauth_clients_created ON mcp_oauth_clients(created_at);

CREATE TABLE mcp_oauth_authorizations (
	id TEXT PRIMARY KEY,
	client_id TEXT NOT NULL REFERENCES mcp_oauth_clients(client_id) ON DELETE CASCADE,
	client_name TEXT NOT NULL,
	code_hash TEXT UNIQUE,
	code_challenge TEXT NOT NULL,
	redirect_uri TEXT NOT NULL,
	state TEXT,
	scope TEXT NOT NULL,
	resource TEXT,
	user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
	status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','denied')),
	expires_at INTEGER NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX idx_mcp_oauth_authorizations_expiry ON mcp_oauth_authorizations(expires_at);

CREATE TABLE mcp_oauth_sessions (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	client_id TEXT NOT NULL,
	client_name TEXT NOT NULL,
	refresh_token_hash TEXT,
	scope TEXT NOT NULL,
	expires_at INTEGER NOT NULL,
	revoked_at INTEGER,
	created_at INTEGER NOT NULL
);
CREATE INDEX idx_mcp_oauth_sessions_user ON mcp_oauth_sessions(user_id);
CREATE INDEX idx_mcp_oauth_sessions_expiry ON mcp_oauth_sessions(expires_at);

CREATE TABLE mcp_oauth_limits (
	id TEXT PRIMARY KEY,
	count INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);
