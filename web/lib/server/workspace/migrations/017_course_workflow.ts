// The course proposal's Workflow and Review agents (see docs/course/proposal.md):
// patterns found in past feedback, human-approved automation instructions with
// an append-only history, revision briefs with their review findings, the run
// queue the worker drains, and one usage row per model call. New tables only,
// so it is idempotent.
export const courseWorkflowWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS course_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('analyze', 'consolidate')),
  configuration TEXT NOT NULL CHECK (configuration IN ('single', 'team', 'full')),
  instruction_version_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
  detail TEXT,
  lease_owner TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS course_runs_queue_idx ON course_runs(status, created_at);

CREATE TABLE IF NOT EXISTS workflow_patterns (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  task_type TEXT NOT NULL,
  intent TEXT NOT NULL,
  automation_type TEXT NOT NULL,
  basis TEXT CHECK (basis IN ('campaign', 'review_round')),
  independent_count INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('proposable', 'insufficient_evidence')),
  reason TEXT NOT NULL,
  examples_json TEXT NOT NULL,
  instruction_text TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_instructions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  origin_project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  pattern_id TEXT REFERENCES workflow_patterns(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS instruction_versions (
  id TEXT PRIMARY KEY,
  instruction_id TEXT NOT NULL REFERENCES workflow_instructions(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  text TEXT NOT NULL,
  automation_type TEXT NOT NULL CHECK (automation_type = 'feedback_consolidation'),
  scope TEXT NOT NULL CHECK (scope IN ('project', 'workspace')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (instruction_id, version)
);
CREATE TRIGGER IF NOT EXISTS instruction_versions_immutable BEFORE UPDATE ON instruction_versions
BEGIN SELECT RAISE(ABORT, 'Instruction versions cannot be changed; edit creates a new version.'); END;

-- Append-only history. Status and enablement are derived from it.
CREATE TABLE IF NOT EXISTS instruction_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  version_id TEXT NOT NULL REFERENCES instruction_versions(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('propose', 'approve', 'edit', 'disable', 'restore', 'revoke', 'enable', 'withdraw')),
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS instruction_events_version_idx ON instruction_events(version_id, created_at);
CREATE TRIGGER IF NOT EXISTS instruction_events_no_update BEFORE UPDATE ON instruction_events
BEGIN SELECT RAISE(ABORT, 'Approval history is append-only.'); END;
CREATE TRIGGER IF NOT EXISTS instruction_events_no_delete BEFORE DELETE ON instruction_events
WHEN EXISTS (SELECT 1 FROM instruction_versions WHERE id = OLD.version_id)
BEGIN SELECT RAISE(ABORT, 'Approval history is append-only.'); END;

CREATE TABLE IF NOT EXISTS revision_briefs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  instruction_version_id TEXT,
  attempt INTEGER NOT NULL,
  content_json TEXT NOT NULL,
  output_status TEXT NOT NULL CHECK (output_status IN ('in_review', 'PASSED', 'needs_human_review', 'superseded')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS revision_briefs_project_idx ON revision_briefs(workspace_id, project_id, created_at);

CREATE TABLE IF NOT EXISTS review_findings (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  brief_id TEXT NOT NULL REFERENCES revision_briefs(id) ON DELETE CASCADE,
  severity TEXT NOT NULL CHECK (severity IN ('blocking', 'warning')),
  found_by TEXT NOT NULL CHECK (found_by IN ('check', 'review_agent')),
  problem TEXT NOT NULL,
  evidence TEXT NOT NULL,
  responsible TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_usage (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT,
  run_id TEXT,
  agent TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  latency_ms INTEGER NOT NULL,
  tool_calls INTEGER NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS model_usage_run_idx ON model_usage(run_id, created_at);

`;
