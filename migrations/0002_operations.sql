CREATE TABLE IF NOT EXISTS operator_jobs (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL CHECK(length(payload)<=2048),
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','done','failed')),
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  result TEXT
);
CREATE INDEX IF NOT EXISTS operator_queue ON operator_jobs(state,created_at);
CREATE INDEX IF NOT EXISTS operator_retention ON operator_jobs(finished_at);
CREATE TABLE IF NOT EXISTS dead_letters (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  scheduled_at INTEGER NOT NULL,
  failed_at INTEGER NOT NULL
);
