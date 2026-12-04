// Starting the feedback → revision brief flow over. A reset archives the
// project's feedback, sources, conflicts, decisions, suggestions, briefs and
// runs: they leave the flow but are never deleted, so a reset can be audited
// and evaluation data is kept. Separate tables keep this safe to re-run.
export const materialsResetsWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS materials_resets (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  reset_by TEXT NOT NULL,
  counts_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS materials_resets_project ON materials_resets(workspace_id, project_id, created_at);
CREATE TABLE IF NOT EXISTS archived_items (
  item_id TEXT PRIMARY KEY,
  item_table TEXT NOT NULL,
  reset_id TEXT NOT NULL REFERENCES materials_resets(id) ON DELETE CASCADE
);
`;
