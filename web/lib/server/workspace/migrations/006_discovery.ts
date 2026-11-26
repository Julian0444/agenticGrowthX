// Live discovery: the source registry (app-wide policy), events found on the
// web (per workspace) and field-level claims with a required HTTPS source.
// New tables only, so it is idempotent and runs on every start.
export const discoveryWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('api', 'ical', 'rss', 'sitemap', 'html_allowed', 'search_only', 'none')),
  status TEXT NOT NULL CHECK (status IN ('allowed', 'verify_only', 'restricted', 'blocked', 'unavailable')),
  tos_note TEXT NOT NULL,
  evidence_url TEXT,
  checked_at TEXT,
  rate_limit_per_minute INTEGER NOT NULL DEFAULT 0 CHECK (rate_limit_per_minute >= 0),
  last_crawled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS discovered_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  catalog_edition_id TEXT,
  title TEXT NOT NULL,
  starts_on TEXT,
  ends_on TEXT,
  city TEXT,
  country TEXT,
  venue TEXT,
  organizer TEXT,
  url TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('candidate', 'verified', 'rejected')),
  first_seen_at TEXT NOT NULL,
  last_verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, url)
);
CREATE INDEX IF NOT EXISTS discovered_events_workspace_idx ON discovered_events(workspace_id, starts_on);

CREATE TABLE IF NOT EXISTS claims (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('discovered_event')),
  subject_id TEXT NOT NULL,
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('supported', 'pending', 'conflicting')),
  source_url TEXT NOT NULL CHECK (source_url LIKE 'https://%'),
  observed_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS claims_subject_idx ON claims(workspace_id, subject_type, subject_id, field);
`;
