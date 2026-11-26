// Triggers that wake a project (inbound email, schedules, changed facts,
// approval decisions, user messages). Every firing is stored with its outcome,
// including ignored ones, so this table is also the trigger log. New table
// only, so it is idempotent; drivers run it after the versioned 004.
export const triggersWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS triggers (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('inbound_email', 'schedule', 'claim_changed', 'approval_decided', 'user_message')),
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  opportunity_id TEXT,
  payload_json TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('task_created', 'ignored')),
  outcome_detail TEXT,
  run_id TEXT,
  task_id TEXT,
  created_at TEXT NOT NULL,
  processed_at TEXT,
  UNIQUE (workspace_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS triggers_project_idx ON triggers(project_id, created_at);
`;
