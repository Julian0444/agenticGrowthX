import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { closeDatabase, database } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import type { ExitCriteriaRegistry, Playbook } from '../lib/contracts/project';
import {
  ProjectStageError,
  WorkspaceNotFound,
  WorkspaceVersionConflict,
  advanceStage,
  createGuestSession,
  createProject,
  createRun,
  createTask,
  evaluateExitCriteria,
  listProjects,
  listStageTransitions,
  readProject,
  readProjectState,
  saveBrief,
  savePlaybook,
} from '../lib/server/workspace/repository';
import { initialWorkspaceMigration } from '../lib/server/workspace/migrations/001_initial';
import { brandWorkspaceMigration } from '../lib/server/workspace/migrations/002_brand';
import { usersWorkspaceMigration } from '../lib/server/workspace/migrations/003_users';

const brief: ResearchBrief = {
  company: 'Acme', website: 'https://acme.example', objective: 'partnerships', audience: 'Developer teams',
  topics: 'AI infrastructure', geography: 'San Francisco', from: '2026-10-01', to: '2026-12-31',
  budget: '15000', currency: 'USD', constraints: '',
};

const limits = { maxTasks: 10, maxScoutPasses: 1, maxParallel: 3 };

/** A small test playbook; the real sponsor and host playbooks arrive in M1.2. */
const playbook: Playbook = {
  id: 'test-sponsor-v1', kind: 'sponsor', version: 1,
  stages: [
    { id: 'intake', name: 'Intake', allowedRoles: ['lead'], limits, exitCriteria: ['brief_saved'] },
    { id: 'discover', name: 'Discover', allowedRoles: ['lead', 'scout'], limits, exitCriteria: ['has_project_run'] },
    { id: 'qualify', name: 'Qualify', allowedRoles: ['lead'], limits, exitCriteria: [] },
  ],
};

/** Criteria with a switch so tests control whether intake is finished. */
function registry(briefSaved: { value: boolean }): ExitCriteriaRegistry {
  return {
    brief_saved: () => ({ met: briefSaved.value, detail: briefSaved.value ? 'The brief is saved.' : 'Save the brief first.' }),
    has_project_run: state => ({ met: state.runs.length > 0, detail: state.runs.length > 0 ? 'Work has started.' : 'Start a run for this project.' }),
  };
}

function useTemporaryDatabase(t: { after: (fn: () => void) => void }): string {
  const directory = mkdtempSync(join(tmpdir(), 'projects-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  savePlaybook(playbook);
  return createGuestSession().workspaceId;
}

test('a project starts at the first stage with its budget, including an unknown amount', (t) => {
  const workspaceId = useTemporaryDatabase(t);
  const known = createProject(workspaceId, { playbookId: playbook.id, goal: 'Sponsor 3 AI infra events in SF in Q1', budget: { amount: 15000, currency: 'USD' } });
  assert.equal(known.stage, 'intake');
  assert.equal(known.status, 'active');
  assert.deepEqual(known.budget, { amount: 15000, currency: 'USD' });
  const unknown = createProject(workspaceId, { playbookId: playbook.id, goal: 'Explore sponsorships', budget: { amount: null, currency: 'EUR' } });
  assert.equal(unknown.budget.amount, null, 'an unknown budget stays unknown, not zero');
  assert.deepEqual(readProject(workspaceId, known.id), known);
  assert.deepEqual(listProjects(workspaceId).map(item => item.id).sort(), [known.id, unknown.id].sort());
});

test('project input is validated', (t) => {
  const workspaceId = useTemporaryDatabase(t);
  const base = { playbookId: playbook.id, goal: 'Sponsor events', budget: { amount: 1000, currency: 'USD' } };
  assert.throws(() => createProject(workspaceId, { ...base, playbookId: 'missing-v1' }), WorkspaceNotFound);
  assert.throws(() => createProject(workspaceId, { ...base, goal: ' ' }), TypeError);
  assert.throws(() => createProject(workspaceId, { ...base, budget: { amount: -5, currency: 'USD' } }), /non-negative/);
  assert.throws(() => createProject(workspaceId, { ...base, budget: { amount: 5, currency: 'dollars' } }), /three-letter/);
});

test('a valid stage move records the transition and its criteria', (t) => {
  const workspaceId = useTemporaryDatabase(t);
  const project = createProject(workspaceId, { playbookId: playbook.id, goal: 'Sponsor events', budget: { amount: 15000, currency: 'USD' } });
  const criteria = registry({ value: true });
  const { project: moved, transition } = advanceStage(workspaceId, project.id, { toStage: 'discover', expectedStage: 'intake' }, criteria);
  assert.equal(moved.stage, 'discover');
  assert.equal(transition.fromStage, 'intake');
  assert.deepEqual(transition.criteria, [{ id: 'brief_saved', met: true, detail: 'The brief is saved.' }]);
  assert.deepEqual(listStageTransitions(workspaceId, project.id).map(item => item.toStage), ['discover']);

  // Discover exits only once the project has work linked to it.
  assert.throws(() => advanceStage(workspaceId, project.id, { toStage: 'qualify' }, criteria), ProjectStageError);
  saveBrief(workspaceId, brief, 0);
  createRun(workspaceId, { projectId: project.id, idempotencyKey: 'discover-run' });
  assert.equal(advanceStage(workspaceId, project.id, { toStage: 'qualify' }, criteria).project.stage, 'qualify');
});

test('invalid stage moves are refused and leave the project unchanged', (t) => {
  const workspaceId = useTemporaryDatabase(t);
  const project = createProject(workspaceId, { playbookId: playbook.id, goal: 'Sponsor events', budget: { amount: 15000, currency: 'USD' } });
  const briefSaved = { value: false };
  const criteria = registry(briefSaved);

  assert.throws(() => advanceStage(workspaceId, project.id, { toStage: 'discover' }, criteria), (error: unknown) => {
    assert.ok(error instanceof ProjectStageError);
    assert.deepEqual(error.criteria, [{ id: 'brief_saved', met: false, detail: 'Save the brief first.' }]);
    assert.match(error.message, /Intake is not finished: Save the brief first\./);
    return true;
  });
  briefSaved.value = true;
  assert.throws(() => advanceStage(workspaceId, project.id, { toStage: 'qualify' }, criteria), /Finish Discover before moving to Qualify/);
  assert.throws(() => advanceStage(workspaceId, project.id, { toStage: 'intake' }, criteria), /cannot return/);
  assert.throws(() => advanceStage(workspaceId, project.id, { toStage: 'launch' }, criteria), /not a stage/);
  assert.throws(() => advanceStage(workspaceId, project.id, { toStage: 'discover', expectedStage: 'qualify' }, criteria), WorkspaceVersionConflict);
  assert.equal(readProject(workspaceId, project.id).stage, 'intake');
  assert.deepEqual(listStageTransitions(workspaceId, project.id), []);
});

test('exit criteria fail closed when a criterion is missing or throws', (t) => {
  const workspaceId = useTemporaryDatabase(t);
  const project = createProject(workspaceId, { playbookId: playbook.id, goal: 'Sponsor events', budget: { amount: null, currency: 'USD' } });
  const state = readProjectState(workspaceId, project.id);
  assert.deepEqual(evaluateExitCriteria(state, {}).map(item => item.met), [false]);
  assert.match(evaluateExitCriteria(state, {})[0].detail, /not defined/);
  const throwing = evaluateExitCriteria(state, { brief_saved: () => { throw new Error('boom'); } });
  assert.equal(throwing[0].met, false);
  assert.match(throwing[0].detail, /could not be evaluated: boom/);
  assert.equal(evaluateExitCriteria(state, { brief_saved: () => ({ met: 'yes' as unknown as boolean, detail: 'truthy is not met' }) })[0].met, false);
  assert.throws(() => advanceStage(workspaceId, project.id, { toStage: 'discover' }, {}), ProjectStageError);
});

test('runs and their tasks carry the project; older runs stay unlinked', (t) => {
  const workspaceId = useTemporaryDatabase(t);
  saveBrief(workspaceId, brief, 0);
  const project = createProject(workspaceId, { playbookId: playbook.id, goal: 'Sponsor events', budget: { amount: 15000, currency: 'USD' } });
  const linked = createRun(workspaceId, { projectId: project.id, idempotencyKey: 'linked' });
  assert.equal(linked.run.projectId, project.id);
  assert.equal(linked.tasks[0].projectId, project.id);
  const followUp = createTask(workspaceId, { runId: linked.run.id, assignedRole: 'scout', objective: 'Find events.' });
  assert.equal(followUp.projectId, project.id, 'follow-up tasks inherit the run project');
  const unlinked = createRun(workspaceId, { idempotencyKey: 'unlinked' });
  assert.equal(unlinked.run.projectId, null);
  assert.equal(unlinked.tasks[0].projectId, null);
  const state = readProjectState(workspaceId, project.id);
  assert.deepEqual(state.runs.map(run => run.id), [linked.run.id]);
  assert.equal(state.tasks.length, 2);
});

test("a workspace cannot read, move or attach work to another workspace's project", (t) => {
  const a = useTemporaryDatabase(t);
  const b = createGuestSession().workspaceId;
  const project = createProject(a, { playbookId: playbook.id, goal: 'A private project', budget: { amount: 5000, currency: 'USD' } });
  assert.throws(() => readProject(b, project.id), WorkspaceNotFound);
  assert.throws(() => readProjectState(b, project.id), WorkspaceNotFound);
  assert.throws(() => listStageTransitions(b, project.id), WorkspaceNotFound);
  assert.throws(() => advanceStage(b, project.id, { toStage: 'discover' }, registry({ value: true })), WorkspaceNotFound);
  assert.deepEqual(listProjects(b), []);
  saveBrief(b, brief, 0);
  assert.throws(() => createRun(b, { projectId: project.id, idempotencyKey: 'steal' }), WorkspaceNotFound);
  assert.equal(readProject(a, project.id).stage, 'intake');
});

test('playbooks are immutable per ID', (t) => {
  useTemporaryDatabase(t);
  assert.deepEqual(savePlaybook(playbook), playbook, 'saving an identical playbook is a no-op');
  const changed = { ...playbook, stages: playbook.stages.slice(0, 2) };
  assert.throws(() => savePlaybook(changed), WorkspaceVersionConflict);
  assert.throws(() => savePlaybook({ ...playbook, id: 'bad id' }), TypeError);
  assert.throws(() => savePlaybook({ ...playbook, id: 'roles-v1', stages: [{ ...playbook.stages[0], allowedRoles: ['janitor' as never] }] }), /unknown role/);
});

test('a database created before projects is upgraded in place, keeping old runs unlinked', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-upgrade-'));
  const path = join(directory, 'workspace.sqlite');
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  // Build the pre-004 schema the way an older install did, with one run in it.
  const legacy = new DatabaseSync(path);
  legacy.exec('PRAGMA foreign_keys = ON;');
  legacy.exec('CREATE TABLE workspace_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  legacy.exec(initialWorkspaceMigration);
  legacy.prepare('INSERT INTO workspace_schema_migrations(version, applied_at) VALUES(1, ?)').run('2026-09-28T00:00:00.000Z');
  legacy.exec(brandWorkspaceMigration);
  legacy.exec(usersWorkspaceMigration);
  legacy.prepare(`INSERT INTO workspaces(id, demo_mode, created_at) VALUES('ws_legacy', 1, '2026-09-28T00:00:00.000Z')`).run();
  legacy.prepare(`INSERT INTO runs(id, workspace_id, status, brief_version, idempotency_key, created_at, updated_at) VALUES('run_legacy', 'ws_legacy', 'succeeded', 1, 'legacy', '2026-09-28T00:00:00.000Z', '2026-09-28T00:00:00.000Z')`).run();
  legacy.close();

  process.env.EVENT_GTM_WORKSPACE_PATH = path;
  const upgraded = database().prepare(`SELECT project_id FROM runs WHERE id = 'run_legacy'`).get() as { project_id: string | null };
  assert.equal(upgraded.project_id, null);
  savePlaybook(playbook);
  assert.equal(createProject('ws_legacy', { playbookId: playbook.id, goal: 'First project on an old install', budget: { amount: null, currency: 'USD' } }).stage, 'intake');
});

test('the projects migration runs once and survives reopening the database', (t) => {
  const workspaceId = useTemporaryDatabase(t);
  const project = createProject(workspaceId, { playbookId: playbook.id, goal: 'Sponsor events', budget: { amount: 1, currency: 'USD' } });
  closeDatabase();
  const applied = database().prepare('SELECT COUNT(*) AS total FROM workspace_schema_migrations WHERE version = 4').get() as { total: number };
  assert.equal(applied.total, 1);
  assert.equal(readProject(workspaceId, project.id).id, project.id);
});
