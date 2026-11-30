import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { controlProjectFromRequest, deleteProjectFromRequest, updateProjectFromRequest } from '../lib/server/pipeline/project-api';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { createGuestSession, createProject, createRun, readProject, saveBrief } from '../lib/server/workspace/repository';

type TaskRow = { assigned_role: string; status: string; project_id: string | null; objective: string };

test('a project can be edited, stopped, resumed, moved to any stage, started over and deleted', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'project-controls-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH; else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const workspaceId = createGuestSession().workspaceId;
  const brief: ResearchBrief = { company: 'Acme', website: 'https://acme.example', objective: 'awareness', audience: 'Founders', topics: 'AI', geography: 'San Francisco', from: '2027-01-01', to: '2027-07-30', budget: '8000', currency: 'USD', constraints: '' };
  saveBrief(workspaceId, brief, 0);
  const project = createProject(workspaceId, { playbookId: 'sponsor-v6', goal: 'Sponsor AI events', budget: { amount: 8000, currency: 'USD' } });
  createRun(workspaceId, { idempotencyKey: 'start', initialRole: 'lead', objective: 'Start this project.', projectId: project.id });
  const tasks = () => database().prepare('SELECT assigned_role, status, project_id, objective FROM tasks WHERE workspace_id = ? ORDER BY created_at, rowid').all(workspaceId) as TaskRow[];
  const queuedFor = (id: string) => tasks().filter(task => task.project_id === id && task.status === 'queued');

  // Edit
  const edited = updateProjectFromRequest(workspaceId, project.id, { goal: 'Sponsor a cybersecurity event', budget: { amount: '10000', currency: 'usd' } });
  assert.deepEqual({ goal: edited.project.goal, budget: edited.project.budget }, { goal: 'Sponsor a cybersecurity event', budget: { amount: 10000, currency: 'USD' } });
  assert.throws(() => updateProjectFromRequest(workspaceId, project.id, { goal: 'x' }), /Describe the project goal/);

  // Stop the agents: unfinished work is cancelled and nothing is queued.
  const paused = controlProjectFromRequest(workspaceId, project.id, { action: 'pause' });
  assert.equal(paused.project.project.status, 'paused');
  assert.equal(paused.cancelledTasks, 1);
  assert.equal(queuedFor(project.id).length, 0);

  // Resume where it was, with a fresh Lead task.
  const resumed = controlProjectFromRequest(workspaceId, project.id, { action: 'resume' });
  assert.equal(resumed.project.project.status, 'active');
  assert.equal(readProject(workspaceId, project.id).stage, 'intake');
  assert.match(queuedFor(project.id)[0].objective, /resumed the project/);

  // Jump forward to any stage: the move is recorded as set by the user, and the old work is cancelled.
  const moved = controlProjectFromRequest(workspaceId, project.id, { action: 'move', stage: 'qualify' });
  assert.equal(moved.project.project.stage, 'qualify');
  assert.equal(moved.cancelledTasks, 1);
  assert.equal(queuedFor(project.id).length, 1);
  assert.match(queuedFor(project.id)[0].objective, /qualify stage.*moved the project here from intake/);
  const transition = database().prepare(`SELECT from_stage, to_stage, criteria_json FROM project_stage_transitions WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(project.id) as { from_stage: string; to_stage: string; criteria_json: string };
  assert.deepEqual({ from: transition.from_stage, to: transition.to_stage, by: JSON.parse(transition.criteria_json).setBy }, { from: 'intake', to: 'qualify', by: 'user' });
  assert.throws(() => controlProjectFromRequest(workspaceId, project.id, { action: 'move', stage: 'party' }), /not a stage/);

  // Back to an earlier stage, and start over from the first.
  assert.equal(controlProjectFromRequest(workspaceId, project.id, { action: 'move', stage: 'discover' }).project.project.stage, 'discover');
  assert.equal(controlProjectFromRequest(workspaceId, project.id, { action: 'restart' }).project.project.stage, 'intake');
  assert.equal(queuedFor(project.id).length, 1, 'only the latest stage start is queued');
  assert.throws(() => controlProjectFromRequest(workspaceId, project.id, { action: 'explode' }), /Choose pause, resume, restart, or move/);

  // Delete: unfinished work is cancelled, the project is gone, its history stays.
  const deleted = deleteProjectFromRequest(workspaceId, project.id);
  assert.equal(deleted.cancelledTasks, 1);
  assert.throws(() => readProject(workspaceId, project.id), /not found/);
  assert.equal(tasks().filter(task => task.status === 'queued').length, 0, 'nothing of the deleted project is left to run');
  assert.ok(tasks().length >= 5, 'task history is kept');
});
