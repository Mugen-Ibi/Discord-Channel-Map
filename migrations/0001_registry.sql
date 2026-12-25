CREATE TABLE IF NOT EXISTS registry (
 guild_id TEXT PRIMARY KEY,
 state TEXT NOT NULL DEFAULT 'pending',
 generation INTEGER NOT NULL DEFAULT 0,
 next_due_at INTEGER NOT NULL,
 last_success_at INTEGER,
 error TEXT,
 updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS registry_due ON registry(state,next_due_at);
