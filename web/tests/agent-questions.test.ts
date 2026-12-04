import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { answerQuestion } from '../lib/server/pipeline/questions';
import { claimNextTask, completeAgentTask, createGuestSession, createProject, createRun, readAgentActivity, saveBrief } from '../lib/server/workspace/repository';

const outcome = { summary: 'I need a decision.', findings: [], confidence: 'medium', blockers: [], nextRecommendedAction: 'none' };
const options = [
  { label: 'Email Mike now', answer: 'Yes, draft the email to Mike for my approval.' },
  { label: 'Find someone else', answer: 'No, look for another contact first.' },
];

test('a question offers its options as buttons, and an answer resumes the work', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-questions-'));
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
  const queued = (projectId: string | null) => database().prepare(`SELECT assigned_role, objective FROM tasks WHERE workspace_id = ? AND status = 'queued' AND project_id IS ?`).all(workspaceId, projectId) as Array<{ assigned_role: string; objective: string }>;
  const ask = (question: string) => {
    const lease = claimNextTask('worker-questions');
    assert.ok(lease && lease.assignedRole === 'lead');
    completeAgentTask({
      workspaceId, taskId: lease.id, workerId: 'worker-questions', expectedBriefVersion: lease.briefVersion!,
      result: { outcome, toolCalls: {} }, runStatus: 'waiting_input', waitForUser: { question, options },
    } as Parameters<typeof completeAgentTask>[0]);
    return lease.id;
  };

  // Outside a project: the answer closes the question and starts a fresh Lead run with it.
  createRun(workspaceId, { idempotencyKey: 'unscoped', initialRole: 'lead', objective: 'Plan the next step.' });
  const unscoped = ask('Should we email Mike?');
  const asked = readAgentActivity(workspaceId).questions;
  assert.equal(asked.length, 1);
  assert.deepEqual({ taskId: asked[0].taskId, question: asked[0].question, options: asked[0].options }, { taskId: unscoped, question: 'Should we email Mike?', options });
  answerQuestion(workspaceId, { taskId: unscoped, answer: options[0].answer });
  assert.equal(readAgentActivity(workspaceId).questions.length, 0);
  const next = queued(null);
  assert.equal(next.length, 1);
  assert.equal(next[0].assigned_role, 'lead');
  assert.match(next[0].objective, /Should we email Mike\?.*draft the email to Mike/);
  assert.throws(() => answerQuestion(workspaceId, { taskId: unscoped, answer: 'Again' }), /already answered/);
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);

  // In a project: the answer is a user message that wakes the project's Lead.
  const project = createProject(workspaceId, { playbookId: 'sponsor-v6', goal: 'Sponsor AI events', budget: { amount: 8000, currency: 'USD' } });
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  createRun(workspaceId, { idempotencyKey: 'project', initialRole: 'lead', objective: 'Start this project.', projectId: project.id });
  const scoped = ask('Which contact should we use?');
  answerQuestion(workspaceId, { taskId: scoped, answer: 'Use your own judgement.' });
  const status = (database().prepare('SELECT status FROM tasks WHERE id = ?').get(scoped) as { status: string }).status;
  assert.notEqual(status, 'waiting_input', 'the waiting task is closed');
  assert.ok(queued(project.id).some(task => task.assigned_role === 'lead'), 'the project Lead picks up the answer');

  // Bad input is refused.
  assert.throws(() => answerQuestion(workspaceId, { taskId: scoped, answer: '   ' }), /Write an answer/);
  assert.throws(() => answerQuestion(workspaceId, { taskId: '../x', answer: 'Yes' }), /Choose a question/);
});
