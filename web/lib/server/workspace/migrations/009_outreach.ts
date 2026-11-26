// Outreach: contacts with a required source and consent basis, the channels
// to reach them, threads and messages (deduplicated on the provider's message
// ID), and the suppression list. The triggers refuse any outbound message to a
// suppressed address, whatever code path writes it. New tables and triggers
// only, so it is idempotent and runs on every start.
export const outreachWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  opportunity_id TEXT REFERENCES opportunities(id) ON DELETE SET NULL,
  organization TEXT NOT NULL,
  name TEXT,
  role_title TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('role_inbox', 'person')),
  source_url TEXT NOT NULL CHECK (source_url LIKE 'https://%'),
  consent_basis TEXT NOT NULL CHECK (consent_basis IN ('published_for_contact', 'legitimate_interest', 'opt_in', 'existing_relationship')),
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS contacts_workspace_idx ON contacts(workspace_id, project_id);

CREATE TABLE IF NOT EXISTS contact_channels (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'form', 'linkedin', 'phone')),
  address TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  verified_at TEXT,
  source_url TEXT NOT NULL CHECK (source_url LIKE 'https://%'),
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, channel, address)
);

CREATE TABLE IF NOT EXISTS outreach_threads (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  opportunity_id TEXT REFERENCES opportunities(id) ON DELETE SET NULL,
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES contact_channels(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'replied', 'closed', 'suppressed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outreach_threads_workspace_idx ON outreach_threads(workspace_id, project_id);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES outreach_threads(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('outbound', 'inbound')),
  status TEXT NOT NULL CHECK (status IN ('draft', 'queued', 'sent', 'received', 'bounced', 'failed', 'cancelled')),
  from_address TEXT,
  to_address TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  provider TEXT,
  provider_message_id TEXT UNIQUE,
  simulated INTEGER NOT NULL DEFAULT 0 CHECK (simulated IN (0, 1)),
  scheduled_for TEXT,
  sent_at TEXT,
  received_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_thread_idx ON messages(workspace_id, thread_id, created_at);

CREATE TABLE IF NOT EXISTS suppression_list (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'form', 'linkedin', 'phone')),
  address TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('unsubscribe', 'bounce', 'complaint', 'manual')),
  source TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, channel, address)
);

CREATE TRIGGER IF NOT EXISTS messages_refuse_suppressed_insert BEFORE INSERT ON messages
WHEN NEW.direction = 'outbound' AND NEW.status IN ('draft', 'queued', 'sent') AND EXISTS (
  SELECT 1 FROM suppression_list s WHERE s.workspace_id = NEW.workspace_id AND s.address = lower(trim(NEW.to_address))
)
BEGIN SELECT RAISE(ABORT, 'SUPPRESSED_RECIPIENT'); END;

CREATE TRIGGER IF NOT EXISTS messages_refuse_suppressed_update BEFORE UPDATE OF to_address, status ON messages
WHEN NEW.direction = 'outbound' AND NEW.status IN ('draft', 'queued', 'sent') AND (OLD.status <> NEW.status OR OLD.to_address <> NEW.to_address) AND EXISTS (
  SELECT 1 FROM suppression_list s WHERE s.workspace_id = NEW.workspace_id AND s.address = lower(trim(NEW.to_address))
)
BEGIN SELECT RAISE(ABORT, 'SUPPRESSED_RECIPIENT'); END;
`;
