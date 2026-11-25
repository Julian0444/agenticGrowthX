// Projects, playbooks and stage history, and a nullable project_id on runs and
// tasks (older rows stay NULL). ALTER TABLE is not idempotent, so this script
// is versioned: drivers apply it once and record PROJECTS_MIGRATION_VERSION in
// workspace_schema_migrations.
export const PROJECTS_MIGRATION_VERSION = 4;

export const projectsWorkspaceMigration = `
CREATE TABLE IF NOT EXISTS playbooks (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('sponsor', 'host')),
  version INTEGER NOT NULL CHECK (version > 0),
  stages_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (kind, version)
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  playbook_id TEXT NOT NULL REFERENCES playbooks(id),
  stage TEXT NOT NULL,
  goal TEXT NOT NULL,
  budget_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_workspace_idx ON projects(workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS project_stage_transitions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  from_stage TEXT NOT NULL,
  to_stage TEXT NOT NULL,
  criteria_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_stage_transitions_idx ON project_stage_transitions(project_id, created_at);

ALTER TABLE runs ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS runs_project_idx ON runs(project_id);
CREATE INDEX IF NOT EXISTS tasks_project_idx ON tasks(project_id);
`;
