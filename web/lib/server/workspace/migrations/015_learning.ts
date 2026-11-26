// Post-event reports and what the workspace learned. A report keeps the
// numbers code computed alongside the Analyst's words; preferences are short
// statements with evidence that later projects' Leads receive. New tables
// only, so it is idempotent.
export const learningWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS project_reports (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  summary TEXT NOT NULL,
  sections_json TEXT NOT NULL,
  metrics_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_reports_project_idx ON project_reports(workspace_id, project_id, created_at);

CREATE TABLE IF NOT EXISTS workspace_preferences (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  statement TEXT NOT NULL,
  evidence TEXT NOT NULL,
  source_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'retired')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
