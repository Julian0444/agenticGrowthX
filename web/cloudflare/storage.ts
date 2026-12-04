import { AsyncLocalStorage } from 'node:async_hooks';
import { initialWorkspaceMigration } from '../lib/server/workspace/migrations/001_initial';
import { brandWorkspaceMigration } from '../lib/server/workspace/migrations/002_brand';
import { usersWorkspaceMigration } from '../lib/server/workspace/migrations/003_users';
import { PROJECTS_MIGRATION_VERSION, projectsWorkspaceMigration } from '../lib/server/workspace/migrations/004_projects';
import { triggersWorkspaceMigration } from '../lib/server/workspace/migrations/005_triggers';
import { discoveryWorkspaceMigration } from '../lib/server/workspace/migrations/006_discovery';
import { toolBudgetsWorkspaceMigration } from '../lib/server/workspace/migrations/007_tool_budgets';
import { freshnessWorkspaceMigration } from '../lib/server/workspace/migrations/008_freshness';
import { outreachWorkspaceMigration } from '../lib/server/workspace/migrations/009_outreach';
import { approvalsWorkspaceMigration } from '../lib/server/workspace/migrations/010_approvals';
import { replyTermsWorkspaceMigration } from '../lib/server/workspace/migrations/011_reply_terms';
import { mailboxesWorkspaceMigration } from '../lib/server/workspace/migrations/012_mailboxes';
import { campaignsWorkspaceMigration } from '../lib/server/workspace/migrations/013_campaigns';
import { metricsWorkspaceMigration } from '../lib/server/workspace/migrations/014_metrics';
import { learningWorkspaceMigration } from '../lib/server/workspace/migrations/015_learning';
import { materialsWorkspaceMigration } from '../lib/server/workspace/migrations/016_materials';
import { courseWorkflowWorkspaceMigration } from '../lib/server/workspace/migrations/017_course_workflow';
import { preferenceReviewsWorkspaceMigration } from '../lib/server/workspace/migrations/018_preference_reviews';
import { materialsResetsWorkspaceMigration } from '../lib/server/workspace/migrations/019_materials_resets';

const current = new AsyncLocalStorage<DurableObjectStorage>();
export function initialize(storage: DurableObjectStorage) {
  storage.transactionSync(() => {
    storage.sql.exec(initialWorkspaceMigration);
    storage.sql.exec(brandWorkspaceMigration);
    storage.sql.exec(usersWorkspaceMigration);
    // Versioned: 004 alters tables, so it must run exactly once per object.
    storage.sql.exec('CREATE TABLE IF NOT EXISTS workspace_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    if (!storage.sql.exec('SELECT 1 FROM workspace_schema_migrations WHERE version = ?', PROJECTS_MIGRATION_VERSION).toArray().length) {
      storage.sql.exec(projectsWorkspaceMigration);
      storage.sql.exec('INSERT INTO workspace_schema_migrations(version, applied_at) VALUES(?, ?)', PROJECTS_MIGRATION_VERSION, new Date().toISOString());
    }
    storage.sql.exec(triggersWorkspaceMigration);
    storage.sql.exec(discoveryWorkspaceMigration);
    storage.sql.exec(toolBudgetsWorkspaceMigration);
    storage.sql.exec(freshnessWorkspaceMigration);
    storage.sql.exec(outreachWorkspaceMigration);
    storage.sql.exec(approvalsWorkspaceMigration);
    storage.sql.exec(replyTermsWorkspaceMigration);
    storage.sql.exec(mailboxesWorkspaceMigration);
    storage.sql.exec(campaignsWorkspaceMigration);
    storage.sql.exec(metricsWorkspaceMigration);
    storage.sql.exec(learningWorkspaceMigration);
    storage.sql.exec(materialsWorkspaceMigration);
    storage.sql.exec(courseWorkflowWorkspaceMigration);
    storage.sql.exec(preferenceReviewsWorkspaceMigration);
    storage.sql.exec(materialsResetsWorkspaceMigration);
  });
}
export function inWorkspace<T>(storage: DurableObjectStorage, operation: () => T): T {
  return current.run(storage, operation);
}
function storage() {
  const value = current.getStore();
  if (!value) throw new Error('A workspace storage context is required.');
  return value;
}
export function database() {
  return {
    prepare(query: string) {
      return {
        get: (...args: (string | number | null)[]) => storage().sql.exec(query, ...args).toArray()[0],
        all: (...args: (string | number | null)[]) => storage().sql.exec(query, ...args).toArray(),
        run: (...args: (string | number | null)[]) => { storage().sql.exec(query, ...args).toArray(); return { changes: Number(storage().sql.exec('SELECT changes() AS count').one().count) }; },
      };
    },
  };
}
export function transaction<T>(operation: () => T): T { return storage().transactionSync(operation); }
export function workspaceCacheScope(): object { return storage(); }
