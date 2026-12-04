import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initialWorkspaceMigration } from './migrations/001_initial';
import { brandWorkspaceMigration } from './migrations/002_brand';
import { usersWorkspaceMigration } from './migrations/003_users';
import { PROJECTS_MIGRATION_VERSION, projectsWorkspaceMigration } from './migrations/004_projects';
import { triggersWorkspaceMigration } from './migrations/005_triggers';
import { discoveryWorkspaceMigration } from './migrations/006_discovery';
import { toolBudgetsWorkspaceMigration } from './migrations/007_tool_budgets';
import { freshnessWorkspaceMigration } from './migrations/008_freshness';
import { outreachWorkspaceMigration } from './migrations/009_outreach';
import { approvalsWorkspaceMigration } from './migrations/010_approvals';
import { replyTermsWorkspaceMigration } from './migrations/011_reply_terms';
import { mailboxesWorkspaceMigration } from './migrations/012_mailboxes';
import { campaignsWorkspaceMigration } from './migrations/013_campaigns';
import { metricsWorkspaceMigration } from './migrations/014_metrics';
import { learningWorkspaceMigration } from './migrations/015_learning';
import { materialsWorkspaceMigration } from './migrations/016_materials';
import { courseWorkflowWorkspaceMigration } from './migrations/017_course_workflow';
import { preferenceReviewsWorkspaceMigration } from './migrations/018_preference_reviews';
import { materialsResetsWorkspaceMigration } from './migrations/019_materials_resets';

let cachedDatabase: { path: string; db: DatabaseSync } | undefined;

function databasePath(): string {
  const configured = process.env.EVENT_GTM_WORKSPACE_PATH?.trim();
  return resolve(configured || resolve(process.cwd(), '.data', 'workspace.sqlite'));
}

export function database(): DatabaseSync {
  const path = databasePath();
  if (cachedDatabase?.path === path) return cachedDatabase.db;
  if (cachedDatabase) cachedDatabase.db.close();
  mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path);
  database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  database.exec('CREATE TABLE IF NOT EXISTS workspace_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const migrationExists = database.prepare('SELECT 1 FROM workspace_schema_migrations WHERE version = 1').get();
  if (!migrationExists) {
    database.exec('BEGIN IMMEDIATE');
    try {
      database.exec(initialWorkspaceMigration);
      database.prepare('INSERT INTO workspace_schema_migrations(version, applied_at) VALUES(1, ?)').run(now());
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      database.close();
      throw error;
    }
  }
  database.exec(brandWorkspaceMigration);
  database.exec(usersWorkspaceMigration);
  if (!database.prepare('SELECT 1 FROM workspace_schema_migrations WHERE version = ?').get(PROJECTS_MIGRATION_VERSION)) {
    database.exec('BEGIN IMMEDIATE');
    try {
      database.exec(projectsWorkspaceMigration);
      database.prepare('INSERT INTO workspace_schema_migrations(version, applied_at) VALUES(?, ?)').run(PROJECTS_MIGRATION_VERSION, now());
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      database.close();
      throw error;
    }
  }
  database.exec(triggersWorkspaceMigration);
  database.exec(discoveryWorkspaceMigration);
  database.exec(toolBudgetsWorkspaceMigration);
  database.exec(freshnessWorkspaceMigration);
  database.exec(outreachWorkspaceMigration);
  database.exec(approvalsWorkspaceMigration);
  database.exec(replyTermsWorkspaceMigration);
  database.exec(mailboxesWorkspaceMigration);
  database.exec(campaignsWorkspaceMigration);
  database.exec(metricsWorkspaceMigration);
  database.exec(learningWorkspaceMigration);
  database.exec(materialsWorkspaceMigration);
  database.exec(courseWorkflowWorkspaceMigration);
  database.exec(preferenceReviewsWorkspaceMigration);
  database.exec(materialsResetsWorkspaceMigration);
  cachedDatabase = { path, db: database };
  return database;
}


// Closes the cached connection so its files can be removed (needed on Windows).
export function closeDatabase(): void {
  cachedDatabase?.db.close();
  cachedDatabase = undefined;
}


function now(): string { return new Date().toISOString(); }
export function workspaceCacheScope(): object { return database(); }
let transactionDepth = 0;
/** Runs `operation` atomically. A nested call becomes a savepoint inside the outer transaction. */
export function transaction<T>(operation: () => T): T {
  const db = database();
  if (transactionDepth > 0) {
    const savepoint = `sp_${transactionDepth}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    transactionDepth += 1;
    try { const result = operation(); db.exec(`RELEASE ${savepoint}`); return result; }
    catch (error) { db.exec(`ROLLBACK TO ${savepoint}`); db.exec(`RELEASE ${savepoint}`); throw error; }
    finally { transactionDepth -= 1; }
  }
  db.exec('BEGIN IMMEDIATE');
  transactionDepth = 1;
  try { const result = operation(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
  finally { transactionDepth = 0; }
}
