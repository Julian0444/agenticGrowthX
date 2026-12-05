// Past campaign materials, organizer replies and the feedback inside them
// (course proposal: "Users would upload past materials and organizer replies").
// Source records are immutable once saved. Conflicts and open decisions are
// raised by people or agents, but only a person can resolve or decide them.
// New tables only, so it is idempotent.
export const materialsWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS source_records (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('past_material', 'organizer_reply', 'invitation_draft', 'note')),
  title TEXT NOT NULL,
  filename TEXT,
  format TEXT NOT NULL CHECK (format IN ('text', 'markdown', 'csv')),
  content TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  campaign_label TEXT,
  added_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS source_records_project_idx ON source_records(workspace_id, project_id, created_at);
CREATE TRIGGER IF NOT EXISTS source_records_immutable BEFORE UPDATE ON source_records
BEGIN SELECT RAISE(ABORT, 'Source records cannot be changed after they are saved.'); END;

CREATE TABLE IF NOT EXISTS feedback_comments (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_record_id TEXT NOT NULL REFERENCES source_records(id) ON DELETE CASCADE,
  campaign_label TEXT,
  review_round TEXT NOT NULL,
  draft_label TEXT NOT NULL,
  author TEXT NOT NULL,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('human', 'agent')),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_comments_project_idx ON feedback_comments(workspace_id, project_id, created_at);
CREATE TRIGGER IF NOT EXISTS feedback_comments_immutable BEFORE UPDATE ON feedback_comments
BEGIN SELECT RAISE(ABORT, 'Feedback comments cannot be changed after they are saved.'); END;

CREATE TABLE IF NOT EXISTS conflict_records (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  summary TEXT NOT NULL,
  raised_by TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  resolution TEXT,
  resolved_by TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conflict_comments (
  conflict_id TEXT NOT NULL REFERENCES conflict_records(id) ON DELETE CASCADE,
  comment_id TEXT NOT NULL REFERENCES feedback_comments(id) ON DELETE CASCADE,
  PRIMARY KEY (conflict_id, comment_id)
);

CREATE TABLE IF NOT EXISTS open_decisions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  conflict_id TEXT REFERENCES conflict_records(id) ON DELETE SET NULL,
  raised_by TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'decided')),
  decision TEXT,
  decided_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS decision_comments (
  decision_id TEXT NOT NULL REFERENCES open_decisions(id) ON DELETE CASCADE,
  comment_id TEXT NOT NULL REFERENCES feedback_comments(id) ON DELETE CASCADE,
  PRIMARY KEY (decision_id, comment_id)
);
`;
