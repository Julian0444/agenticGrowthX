// Scheduled discovery and freshness. project_discovered_events records which
// projects found an event, so a changed date or venue wakes the projects that
// depend on it. freshness_checks keeps the last re-verification attempt per
// event, including failures, so a broken page is not fetched on every tick.
// New tables only, so it is idempotent and runs on every start.
export const freshnessWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS project_discovered_events (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  discovered_event_id TEXT NOT NULL REFERENCES discovered_events(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, discovered_event_id)
);
CREATE INDEX IF NOT EXISTS project_discovered_events_event_idx ON project_discovered_events(workspace_id, discovered_event_id);

CREATE TABLE IF NOT EXISTS freshness_checks (
  discovered_event_id TEXT PRIMARY KEY REFERENCES discovered_events(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  checked_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('verified', 'changed', 'no_event', 'refused', 'failed')),
  detail TEXT
);
`;
