// Approval requests and executions. An agent can only request an action; a
// person approves the exact payload (fixed by its hash); the executor runs it
// at most once (approval_id is UNIQUE in executions). New tables only, so it
// is idempotent and runs on every start.
export const approvalsWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS approval_requests (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  opportunity_id TEXT REFERENCES opportunities(id) ON DELETE SET NULL,
  task_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('send_email', 'publish_event', 'post_social')),
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  summary TEXT NOT NULL,
  recipient TEXT,
  channel TEXT NOT NULL,
  account TEXT NOT NULL,
  cost_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'superseded', 'executed', 'failed')),
  requested_by TEXT NOT NULL,
  decided_by TEXT,
  decided_at TEXT,
  decision_note TEXT,
  supersedes_id TEXT REFERENCES approval_requests(id),
  scheduled_for TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS approval_requests_workspace_idx ON approval_requests(workspace_id, status, created_at);

CREATE TABLE IF NOT EXISTS executions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  approval_id TEXT NOT NULL UNIQUE REFERENCES approval_requests(id),
  kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  simulated INTEGER NOT NULL DEFAULT 0 CHECK (simulated IN (0, 1)),
  external_id TEXT,
  external_url TEXT,
  result_json TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
`;
