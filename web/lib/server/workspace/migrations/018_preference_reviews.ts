// A person approves or rejects each preference the Analyst proposes. Only
// approved preferences reach later projects' Leads. Preferences saved before
// this table existed have no row and keep their earlier behavior.
export const preferenceReviewsWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS preference_reviews (
  preference_id TEXT PRIMARY KEY REFERENCES workspace_preferences(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('proposed', 'approved', 'rejected')),
  decided_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);
`;
