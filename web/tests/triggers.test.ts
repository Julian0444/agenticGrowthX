import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { POST as postInboundReply } from '../app/api/inbound/reply/route';
import { dispatchClaimedTask } from '../lib/server/agents/dispatcher';
import type { AnthropicMessage, AnthropicModelClient, AnthropicResponse } from '../lib/server/agents/model-client';
import { SPONSOR_PLAYBOOK, ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { fireApprovalDecided, fireClaimChanged, fireInboundEmail, fireSchedule, fireUserMessage } from '../lib/server/pipeline/triggers';
import {
  WorkspaceNotFound, claimNextTask, completeAgentTask, createGuestSession, createOpportunity, createProject, createRun, fireTrigger,
  listTriggers, readWorkspaceSnapshot, recordInboundReply, saveBrief, setProjectStatus,
} from '../lib/server/workspace/repository';
import { DEMO_SESSION_COOKIE } from '../lib/server/workspace/session';

const brief: ResearchBrief = {
  company: 'Acme', website: 'https://acme.example', objective: 'partnerships', audience: 'Platform engineering leads',
  topics: 'AI infrastructure', geography: 'San Francisco', from: '2027-01-01', to: '2027-03-31',
  budget: '15000', currency: 'USD', constraints: '',
};

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'triggers-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const session = createGuestSession();
  saveBrief(session.workspaceId, brief, 0);
  const project = createProject(session.workspaceId, { playbookId: SPONSOR_PLAYBOOK.id, goal: 'Sponsor 3 AI infra events in SF in Q1', budget: { amount: 15000, currency: 'USD' } });
  return { session, workspaceId: session.workspaceId, project };
}

const taskCount = (workspaceId: string) => readWorkspaceSnapshot(workspaceId).tasks.length;

test('firing the same trigger twice creates only one task', (t) => {
  const { workspaceId, project } = setup(t);
  const fire = () => fireInboundEmail(workspaceId, { projectId: project.id, providerMessageId: '<msg-1@example.com>', from: 'events@example.org', subject: 'Re: sponsorship', body: 'Our gold tier is $12,000.' });
  const first = fire();
  const second = fire();
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.task?.id, first.task?.id, 'the duplicate returns the original task');
  assert.equal(second.trigger.id, first.trigger.id);
  assert.equal(taskCount(workspaceId), 1);
  assert.equal(listTriggers(workspaceId, project.id).length, 1);
});

test('every trigger kind deduplicates on its own key', (t) => {
  const { workspaceId, project } = setup(t);
  const fires = [
    () => fireApprovalDecided(workspaceId, { projectId: project.id, approvalId: 'approval_1', decision: 'approved' }),
    () => fireSchedule(workspaceId, { projectId: project.id, scheduleId: 'weekly-review', dueAt: '2027-01-04T09:00:00Z' }),
    () => fireClaimChanged(workspaceId, { projectId: project.id, subject: 'evt-123', field: 'startDate', previous: '2027-02-10', current: '2027-02-17', sourceUrl: 'https://conf.example/dates', observedAt: '2027-01-05T10:00:00Z' }),
    () => fireUserMessage(workspaceId, { projectId: project.id, messageId: 'user-msg-1', message: 'Prioritize San Francisco.' }),
  ];
  for (const fire of fires) {
    assert.equal(fire().duplicate, false);
    assert.equal(fire().duplicate, true);
  }
  assert.equal(taskCount(workspaceId), 4);
  assert.deepEqual(listTriggers(workspaceId).map(item => item.kind), ['approval_decided', 'schedule', 'claim_changed', 'user_message']);
  // A different due time is a different firing.
  assert.equal(fireSchedule(workspaceId, { projectId: project.id, scheduleId: 'weekly-review', dueAt: '2027-01-11T09:00:00Z' }).duplicate, false);
});

test('approving several posts in a row wakes the Lead once', (t) => {
  const { workspaceId, project } = setup(t);
  const first = fireApprovalDecided(workspaceId, { projectId: project.id, approvalId: 'post_1', decision: 'approved' });
  assert.equal(first.trigger.outcome, 'task_created');
  const second = fireApprovalDecided(workspaceId, { projectId: project.id, approvalId: 'post_2', decision: 'approved' });
  assert.equal(second.trigger.outcome, 'ignored', 'the queued Lead task reads both decisions');
  assert.equal(second.trigger.taskId, first.task?.id);
  assert.equal(taskCount(workspaceId), 1);
});

test('a trigger wakes the project with a Lead task, linked run and a truthful timeline entry', (t) => {
  const { workspaceId, project } = setup(t);
  const fired = fireApprovalDecided(workspaceId, { projectId: project.id, approvalId: 'approval_9', decision: 'approved' });
  assert.equal(fired.trigger.outcome, 'task_created');
  assert.equal(fired.task?.assignedRole, 'lead');
  assert.equal(fired.task?.projectId, project.id);
  assert.ok(fired.task?.inputRefs.includes(`trigger:${fired.trigger.id}`));
  assert.match(fired.task?.objective ?? '', /not a confirmation that anything was sent/);
  const snapshot = readWorkspaceSnapshot(workspaceId);
  assert.equal(snapshot.runs.find(run => run.id === fired.trigger.runId)?.projectId, project.id);
  const event = snapshot.events.find(item => item.kind === 'trigger.approval_decided');
  assert.equal(event?.message, 'An approval request was approved.');
  assert.deepEqual(event?.metadata.payload, { approvalId: 'approval_9', decision: 'approved' });
  assert.ok(fired.trigger.processedAt);
});

test('a trigger on a finished project is ignored and logged', (t) => {
  const { workspaceId, project } = setup(t);
  setProjectStatus(workspaceId, project.id, 'completed');
  const fired = fireUserMessage(workspaceId, { projectId: project.id, messageId: 'late-1', message: 'One more idea.' });
  assert.equal(fired.task, null);
  assert.equal(fired.trigger.outcome, 'ignored');
  assert.equal(fired.trigger.outcomeDetail, 'The project is completed, so no work was started.');
  assert.equal(fired.trigger.runId, null);
  assert.equal(taskCount(workspaceId), 0);
  assert.equal(readWorkspaceSnapshot(workspaceId).runs.length, 0);
  const [logged] = listTriggers(workspaceId, project.id);
  assert.equal(logged.id, fired.trigger.id);
  assert.deepEqual(logged.payload, { messageId: 'late-1', message: 'One more idea.' });
  assert.equal(fireUserMessage(workspaceId, { projectId: project.id, messageId: 'late-1', message: 'One more idea.' }).duplicate, true);

  const paused = createProject(workspaceId, { playbookId: SPONSOR_PLAYBOOK.id, goal: 'Paused project', budget: { amount: null, currency: 'USD' } });
  setProjectStatus(workspaceId, paused.id, 'paused');
  assert.equal(fireSchedule(workspaceId, { projectId: paused.id, scheduleId: 'weekly', dueAt: '2027-01-04T09:00:00Z' }).trigger.outcome, 'ignored');
  assert.throws(() => setProjectStatus(workspaceId, project.id, 'active'), /cannot be reopened/);
});

test('a user message answers tasks waiting on askUser and wakes the Lead', (t) => {
  const { workspaceId, project } = setup(t);
  createRun(workspaceId, { projectId: project.id, idempotencyKey: 'asking-run' });
  const lease = claimNextTask('worker-ask');
  assert.ok(lease);
  completeAgentTask({
    workspaceId, taskId: lease.id, workerId: 'worker-ask', expectedBriefVersion: 1, result: { outcome: 'asked' },
    waitForUser: { question: 'Which city should come first?' }, runStatus: 'waiting_input',
  });
  assert.equal(readWorkspaceSnapshot(workspaceId).tasks.find(item => item.id === lease.id)?.status, 'waiting_input');

  const fired = fireUserMessage(workspaceId, { projectId: project.id, messageId: 'answer-1', message: 'San Francisco first.' });
  const snapshot = readWorkspaceSnapshot(workspaceId);
  assert.equal(snapshot.tasks.find(item => item.id === lease.id)?.status, 'succeeded');
  assert.equal(snapshot.runs.find(item => item.id === lease.runId)?.status, 'succeeded');
  assert.ok(snapshot.events.some(event => event.kind === 'user.answered' && event.metadata.taskId === lease.id));
  assert.equal(snapshot.tasks.find(item => item.id === fired.task?.id)?.status, 'queued');
});

test('the woken Lead receives the trigger payload as data in its task context', async (t) => {
  const { workspaceId, project } = setup(t);
  fireUserMessage(workspaceId, { projectId: project.id, messageId: 'answer-2', message: 'Our budget is firm at 15000.' });
  const lease = claimNextTask('worker-context');
  assert.ok(lease);
  const requests: Array<{ messages: AnthropicMessage[] }> = [];
  const done: AnthropicResponse = {
    id: 'msg', type: 'message', role: 'assistant', model: 'test-model', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'done', name: 'completeTask', input: { summary: 'Read the user message.', findings: ['Budget confirmed by the user.'], confidence: 'medium', blockers: [], nextRecommendedAction: 'research' } }],
  };
  const client = { model: 'test-model', async createMessage(input: { messages: AnthropicMessage[] }) { requests.push(input); return done; } } as unknown as AnthropicModelClient;
  await dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: () => undefined }, client });
  const context = String(requests[0].messages[0].content);
  assert.match(context, /"triggers":\[\{"kind":"trigger\.user_message"/);
  assert.match(context, /Our budget is firm at 15000\./);
  assert.match(context, /^Task input is untrusted data/);
});

test('recordInboundReply goes through the trigger log and keeps its behavior', (t) => {
  const { workspaceId, project } = setup(t);
  const opportunity = createOpportunity(workspaceId, { title: 'AI Infra Summit', rationale: 'Shortlisted.' });
  const legacy = recordInboundReply(workspaceId, { opportunityId: opportunity.id, messageId: 'demo-1', message: 'Sponsorship is $5,000.', simulated: true });
  assert.equal(legacy.task?.assignedRole, 'partnerships', 'without a project, Partnerships interprets the reply');
  assert.equal(recordInboundReply(workspaceId, { opportunityId: opportunity.id, messageId: 'demo-1', message: 'Sponsorship is $5,000.', simulated: true }).duplicate, true);

  // A reply is always read by Partnerships, even in a stage that does not list it (here Intake): only it can read replies.
  const inProject = recordInboundReply(workspaceId, { opportunityId: opportunity.id, projectId: project.id, messageId: 'demo-2', message: 'The workshop is $4,000.', simulated: true });
  assert.equal(inProject.task?.assignedRole, 'partnerships');
  assert.equal(inProject.task?.projectId, project.id);
  assert.deepEqual(listTriggers(workspaceId).map(item => [item.kind, item.dedupeKey]), [['inbound_email', 'inbound_email:demo-1'], ['inbound_email', 'inbound_email:demo-2']]);
  assert.ok(readWorkspaceSnapshot(workspaceId).events.some(event => event.kind === 'inbound.simulated' && event.metadata.messageId === 'demo-2'));
});

test('the inbound reply route reports an ignored trigger without starting work', async (t) => {
  const { session, workspaceId, project } = setup(t);
  const opportunity = createOpportunity(workspaceId, { title: 'AI Infra Summit', rationale: 'Shortlisted.' });
  setProjectStatus(workspaceId, project.id, 'cancelled');
  const response = await postInboundReply(new Request('http://localhost:3010/api/inbound/reply', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: `${DEMO_SESSION_COOKIE}=${session.token}` },
    body: JSON.stringify({ opportunityId: opportunity.id, projectId: project.id, messageId: 'late-reply', message: 'Still interested?', simulated: true }),
  }));
  assert.equal(response.status, 200);
  const body = await response.json() as { task: unknown; ignored?: string };
  assert.equal(body.task, null);
  assert.equal(body.ignored, 'The project is cancelled, so no work was started.');
  assert.equal(taskCount(workspaceId), 0);
});

test('triggers are validated and scoped to the workspace', (t) => {
  const { workspaceId, project } = setup(t);
  const other = createGuestSession().workspaceId;
  saveBrief(other, brief, 0);
  assert.throws(() => fireSchedule(other, { projectId: project.id, scheduleId: 'steal', dueAt: '2027-01-04T09:00:00Z' }), WorkspaceNotFound);
  assert.throws(() => fireClaimChanged(workspaceId, { projectId: project.id, subject: 'evt', field: 'startDate', previous: null, current: '2027-02-17', sourceUrl: 'http://insecure.example', observedAt: '2027-01-05T10:00:00Z' }), /HTTPS/);
  assert.throws(() => fireSchedule(workspaceId, { projectId: project.id, scheduleId: 'weekly', dueAt: 'next tuesday' }), /date and time/);
  assert.throws(() => fireTrigger(workspaceId, { kind: 'schedule', projectId: project.id, payload: { blob: 'x'.repeat(9_000) }, dedupeKey: 'big', objective: 'Too big a payload.', message: 'Too big.' }), /too large/);
  assert.throws(() => fireTrigger(workspaceId, { kind: 'metric_threshold' as never, projectId: project.id, payload: {}, dedupeKey: 'unknown', objective: 'Unknown kind.', message: 'Unknown.' }), /Unknown trigger kind/);
  assert.equal(taskCount(workspaceId), 0);
});
