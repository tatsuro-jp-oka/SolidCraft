-- SolidCraft Web — D1 schema
CREATE TABLE IF NOT EXISTS designs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  doc TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_designs_updated_at ON designs(updated_at);

-- Append-only history used for undo (each saved revision keeps its full document).
CREATE TABLE IF NOT EXISTS revisions (
  design_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  doc TEXT NOT NULL,
  summary TEXT,
  source TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (design_id, revision)
);

-- Small key/value store (active_design_id etc.)
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
