import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { EXIT_CRITERIA, ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { claimNextTask, completeAgentTask, createGuestSession, createProject, createRun, readWorkspaceSnapshot, saveBrief } from '../lib/server/workspace/repository';

test('a project that enters a new stage gets a Lead task to start it, so it does not sit idle', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'stage-start-'));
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
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  createRun(workspaceId, { idempotencyKey: 'start', initialRole: 'lead', objective: 'Start this project.', projectId: project.id });
  // An earlier question in this project, still waiting when the stage moves on.
  createRun(workspaceId, { idempotencyKey: 'earlier', initialRole: 'lead', objective: 'Ask something.', projectId: project.id });
  database().prepare(`UPDATE tasks SET status = 'waiting_input' WHERE workspace_id = ? AND idempotency_key LIKE '%earlier%'`).run(workspaceId);
  const earlier = database().prepare(`SELECT id FROM tasks WHERE workspace_id = ? AND status = 'waiting_input'`).get(workspaceId) as { id: string };
  assert.ok(earlier);
  const lease = claimNextTask('worker-stage');
  assert.ok(lease && lease.assignedRole === 'lead' && lease.projectId === project.id);

  completeAgentTask({
    workspaceId, taskId: lease.id, workerId: 'worker-stage', expectedBriefVersion: lease.briefVersion!,
    result: { outcome: { summary: 'Intake is done.', findings: [], confidence: 'high', blockers: [], nextRecommendedAction: 'none' }, toolCalls: {} },
    runStatus: 'succeeded',
    stageAdvance: { projectId: project.id, toStage: 'discover', expectedStage: 'intake', criteria: EXIT_CRITERIA },
  } as Parameters<typeof completeAgentTask>[0]);

  assert.equal((database().prepare('SELECT status FROM tasks WHERE id = ?').get(earlier.id) as { status: string }).status, 'cancelled', 'the earlier question is set aside');
  const queued = database().prepare(`SELECT assigned_role, objective, idempotency_key FROM tasks WHERE workspace_id = ? AND project_id = ? AND status = 'queued'`).all(workspaceId, project.id) as Array<{ assigned_role: string; objective: string; idempotency_key: string }>;
  assert.equal(queued.length, 1);
  assert.equal(queued[0].assigned_role, 'lead');
  assert.match(queued[0].objective, /is in the discover stage/);
  assert.match(queued[0].idempotency_key, /^stage-start:/);
  const stageRun = database().prepare(`SELECT r.id, r.brief_version, r.project_id FROM runs r JOIN tasks t ON t.run_id = r.id WHERE t.idempotency_key LIKE 'stage-start:%'`).get() as { id: string; brief_version: number; project_id: string };
  assert.notEqual(stageRun.id, lease.runId, 'the new stage starts in a fresh run');
  assert.equal(stageRun.brief_version, lease.briefVersion, 'on the current brief, so its result is not set aside as stale');
  assert.equal(stageRun.project_id, project.id);
  assert.ok(readWorkspaceSnapshot(workspaceId).runs.some(item => item.id === stageRun.id && item.status === 'queued'));
});
