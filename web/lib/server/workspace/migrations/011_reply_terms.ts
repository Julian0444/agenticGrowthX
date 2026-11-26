// Reply labels and stated terms. A label is set by deterministic code when a
// reply arrives (an agent may relabel it); terms are values an organizer
// stated in a reply, kept as stated, not confirmed. New tables only, so it is
// idempotent and runs on every start.
export const replyTermsWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS message_labels (
  message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  label TEXT NOT NULL CHECK (label IN ('interested', 'pricing', 'decline', 'out_of_office', 'unsubscribe', 'unclear')),
  evidence TEXT,
  labeled_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_terms (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES outreach_threads(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('stated', 'confirmed')),
  created_at TEXT NOT NULL,
  UNIQUE (message_id, field, value)
);
CREATE INDEX IF NOT EXISTS thread_terms_thread_idx ON thread_terms(workspace_id, thread_id);
`;
