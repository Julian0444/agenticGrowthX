// Campaigns for a hosted event: a dated calendar and its assets (emails,
// LinkedIn and X posts, community posts, partner kits). Assets are copy until
// a person approves them. New tables only, so it is idempotent.
export const campaignsWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('planning', 'active', 'completed', 'cancelled')),
  event_date TEXT NOT NULL,
  event_location TEXT,
  draft_version INTEGER NOT NULL,
  channels_json TEXT NOT NULL,
  calendar_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS campaigns_workspace_idx ON campaigns(workspace_id, opportunity_id);

CREATE TABLE IF NOT EXISTS campaign_assets (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  slot_key TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'linkedin', 'x', 'community', 'partner_kit')),
  purpose TEXT NOT NULL,
  content_json TEXT NOT NULL,
  creative_url TEXT,
  scheduled_for TEXT,
  approval_id TEXT REFERENCES approval_requests(id),
  status TEXT NOT NULL CHECK (status IN ('draft', 'pending_approval', 'approved', 'done', 'failed', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (campaign_id, slot_key)
);
`;
