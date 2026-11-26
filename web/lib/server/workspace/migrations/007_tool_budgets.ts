// Per-project counters for paid or rate-limited tools (web search, page
// fetches, page renders). Each row holds what was used and the cap. New table
// only, so it is idempotent and runs on every start.
export const toolBudgetsWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS project_tool_usage (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  tool TEXT NOT NULL CHECK (tool IN ('search', 'fetch', 'render')),
  used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
  limit_value INTEGER NOT NULL CHECK (limit_value >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, tool)
);
`;
