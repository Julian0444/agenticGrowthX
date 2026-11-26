// Outcome metrics with their source: registrations and check-ins (Luma),
// opens, clicks and replies (email), meetings (CRM) and known spend. One row
// per source event, so re-ingesting is a no-op. No guest emails or names are
// stored; only counts and external IDs. New table only, so it is idempotent.
export const metricsWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS metrics (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  opportunity_id TEXT REFERENCES opportunities(id) ON DELETE SET NULL,
  campaign_id TEXT REFERENCES campaigns(id) ON DELETE SET NULL,
  metric TEXT NOT NULL CHECK (metric IN ('registration', 'attendance', 'open', 'click', 'reply', 'meeting', 'cost')),
  value REAL NOT NULL,
  unit TEXT,
  source TEXT NOT NULL CHECK (source IN ('luma', 'email', 'hubspot', 'approval', 'manual')),
  source_ref TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, source, metric, source_ref)
);
CREATE INDEX IF NOT EXISTS metrics_project_idx ON metrics(workspace_id, project_id, metric);
`;
