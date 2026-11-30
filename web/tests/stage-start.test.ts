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
  const lease = claimNextTask('worker-stage');
  assert.ok(lease && lease.assignedRole === 'lead' && lease.projectId === project.id);

  completeAgentTask({
    workspaceId, taskId: lease.id, workerId: 'worker-stage', expectedBriefVersion: lease.briefVersion!,
    result: { outcome: { summary: 'Intake is done.', findings: [], confidence: 'high', blockers: [], nextRecommendedAction: 'none' }, toolCalls: {} },
    runStatus: 'succeeded',
    stageAdvance: { projectId: project.id, toStage: 'discover', expectedStage: 'intake', criteria: EXIT_CRITERIA },
  } as Parameters<typeof completeAgentTask>[0]);

  const queued = database().prepare(`SELECT assigned_role, objective, idempotency_key FROM tasks WHERE workspace_id = ? AND project_id = ? AND status = 'queued'`).all(workspaceId, project.id) as Array<{ assigned_role: string; objective: string; idempotency_key: string }>;
  assert.equal(queued.length, 1);
  assert.equal(queued[0].assigned_role, 'lead');
  assert.match(queued[0].objective, /just moved to the discover stage/);
  assert.match(queued[0].idempotency_key, /^stage-start:/);
  const run = readWorkspaceSnapshot(workspaceId).runs.find(item => item.id === lease.runId);
  assert.equal(run?.status, 'queued', 'the run stays open for the new stage');
});
