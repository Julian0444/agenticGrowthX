// A workspace's connected sending mailbox (Gmail via OAuth). Tokens are
// stored encrypted with a key derived from OUTREACH_TOKEN_SECRET and are read
// only by the executor's providers. New table only, so it is idempotent.
export const mailboxesWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS mailbox_connections (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('gmail')),
  email TEXT NOT NULL,
  refresh_token_enc TEXT NOT NULL,
  access_token_enc TEXT,
  access_expires_at TEXT,
  scopes TEXT NOT NULL,
  connected_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
