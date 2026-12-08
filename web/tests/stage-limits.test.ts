import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase } from '@growthx/storage';
import type { AgentTask, WorkspaceAgentRole, WorkspaceOpportunity } from '../lib/contracts/agent-workspace';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import type { ProjectState } from '../lib/contracts/project';
import { dispatchClaimedTask } from '../lib/server/agents/dispatcher';
import type { AnthropicMessage, AnthropicModelClient, AnthropicResponse } from '../lib/server/agents/model-client';
import type { AgentRuntimeRepository } from '../lib/server/agents/runtime';
import { SPONSOR_PLAYBOOK, advanceProjectStage, ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import {
  claimNextTask, completeAgentTask, createGuestSession, createProject, createRun, readProject, readWorkspaceSnapshot, saveBrief,
} from '../lib/server/workspace/repository';

const timestamp = '2026-09-28T12:00:00.000Z';
const fixedNow = () => new Date(timestamp);

const brief: ResearchBrief = {
  company: 'Example Co', website: 'https://example.com', objective: 'partnerships', audience: 'Platform engineering leads',
  topics: 'AI infrastructure', geography: 'San Francisco', from: '2027-01-01', to: '2027-03-31',
  budget: '15000', currency: 'USD', constraints: '',
};

const finalInput = {
  summary: 'Reviewed the project stage and chose the next work.', findings: ['The stage limits were respected.'],
  confidence: 'medium', blockers: [], nextRecommendedAction: 'research',
};

function response(content: AnthropicResponse['content']): AnthropicResponse {
  return { id: 'msg_test', type: 'message', role: 'assistant', model: 'test-model', content, stop_reason: 'tool_use' };
}
const toolUse = (id: string, name: string, input: unknown) => ({ type: 'tool_use' as const, id, name, input });

function scriptedClient(responses: AnthropicResponse[], requests: Array<{ messages: AnthropicMessage[] }> = []) {
  return {
    model: 'test-model',
    async createMessage(input: { messages: AnthropicMessage[] }) {
      requests.push(input);
      const next = responses.shift();
      if (!next) throw new Error('Scripted model exhausted.');
      return next;
    },
  } as unknown as AnthropicModelClient;
}

/** Tool results the model received, by tool-use ID. */
function toolResults(requests: Array<{ messages: AnthropicMessage[] }>) {
  return requests.flatMap(request => request.messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []))
    .filter(block => block.type === 'tool_result') as unknown as Array<{ tool_use_id: string; is_error?: boolean; content: unknown }>;
}
const resultFor = (requests: Array<{ messages: AnthropicMessage[] }>, id: string) => toolResults(requests).find(block => block.tool_use_id === id);

function opportunity(id: string): WorkspaceOpportunity {
  return { id, catalogEventId: null, title: `Event ${id}`, state: 'planned', action: 'sponsor', fit: 70, rationale: 'Shortlisted.', evidenceIds: [], createdAt: timestamp, updatedAt: timestamp };
}

function task(overrides: Partial<AgentTask>): AgentTask {
  return {
    id: `task_${Math.random().toString(36).slice(2)}`, runId: 'run_test', opportunityId: null, projectId: 'project_1', assignedRole: 'scout', objective: 'Earlier work.',
    status: 'succeeded', inputRefs: [], resultRefs: [], result: null, attempts: 1, createdAt: timestamp, updatedAt: timestamp, ...overrides,
  };
}

/** A sponsor project in the given stage, entered at `timestamp`. */
function projectState(stage: string, overrides: Partial<ProjectState> = {}): ProjectState {
  return {
    project: { id: 'project_1', playbookId: SPONSOR_PLAYBOOK.id, stage, goal: 'Sponsor 3 AI infra events', budget: { amount: 15000, currency: 'USD' }, status: 'active', createdAt: timestamp, updatedAt: timestamp },
    playbook: SPONSOR_PLAYBOOK, stageEnteredAt: timestamp, brief, runs: [], tasks: [], opportunities: [], drafts: [], campaignActions: [], ...overrides,
  };
}

function claim(role: WorkspaceAgentRole, opportunities: WorkspaceOpportunity[] = [], projectId: string | null = 'project_1') {
  const current: AgentTask = {
    id: 'task_current', runId: 'run_test', opportunityId: null, projectId, assignedRole: role, objective: 'Decide the next work for this project.',
    status: 'running', inputRefs: ['brief:1'], resultRefs: [], result: null, attempts: 1, createdAt: timestamp, updatedAt: timestamp,
  };
  return {
    ...current, workspaceId: 'workspace_test', leaseOwner: 'worker_test', leaseUntil: '2026-09-28T12:05:00.000Z',
    run: { id: 'run_test', status: 'running' as const, briefVersion: 1, opportunityId: null, projectId, error: null, createdAt: timestamp, updatedAt: timestamp },
    brief, briefVersion: 1, opportunity: null, opportunities, runTasks: [current], runEvents: [], draft: null,
  };
}

function stubRepository(state: ProjectState, completed: unknown[]): AgentRuntimeRepository {
  return {
    completeAgentTask: input => { completed.push(input); return undefined; },
    failTask: () => undefined,
    readCompanyBrand: () => null,
    readProjectState: () => state,
  };
}

const partnershipsTask = (id: string, opportunityId: string) => toolUse(id, 'createTask', {
  assignedRole: 'partnerships', objective: `Prepare organizer questions for ${opportunityId}.`, opportunityId, opportunityCreateIndex: null, inputRefs: [],
});

test('Lead fans out up to the stage parallel limit in one decision', async () => {
  const opportunities = ['opp_a', 'opp_b', 'opp_c', 'opp_d'].map(opportunity);
  const completed: Array<{ nextTasks?: Array<{ assignedRole: string; opportunityId: string | null }> }> = [];
  const requests: Array<{ messages: AnthropicMessage[] }> = [];
  const client = scriptedClient([
    response([partnershipsTask('t1', 'opp_a'), partnershipsTask('t2', 'opp_b'), partnershipsTask('t3', 'opp_c'), partnershipsTask('t4', 'opp_d')]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ], requests);
  await dispatchClaimedTask(claim('lead', opportunities), { repository: stubRepository(projectState('engage', { opportunities }), completed), client, now: fixedNow });

  assert.equal(SPONSOR_PLAYBOOK.stages.find(item => item.id === 'engage')?.limits.maxParallel, 3);
  assert.deepEqual(completed[0].nextTasks?.map(item => [item.assignedRole, item.opportunityId]), [
    ['partnerships', 'opp_a'], ['partnerships', 'opp_b'], ['partnerships', 'opp_c'],
  ]);
  const fourth = resultFor(requests, 't4');
  assert.equal(fourth?.is_error, true);
  assert.match(String(fourth?.content), /Stage at most 3 follow-up tasks in one decision/);
});

test('a role outside the current stage is rejected', async () => {
  const completed: Array<{ nextTasks?: unknown[] }> = [];
  const requests: Array<{ messages: AnthropicMessage[] }> = [];
  const client = scriptedClient([
    response([toolUse('scout', 'createTask', { assignedRole: 'scout', objective: 'Search the catalog again for more events.', opportunityId: null, opportunityCreateIndex: null, inputRefs: [] })]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ], requests);
  await dispatchClaimedTask(claim('lead'), { repository: stubRepository(projectState('engage'), completed), client, now: fixedNow });
  const rejected = resultFor(requests, 'scout');
  assert.equal(rejected?.is_error, true);
  assert.match(String(rejected?.content), /Scout is not part of the Engage stage\. This stage allows: Lead, Partnerships\./);
  assert.equal(completed[0].nextTasks?.length ?? 0, 0);
});

test('Scout passes and task totals are counted per stage, across runs', async () => {
  const scoutTask = toolUse('scout', 'createTask', { assignedRole: 'scout', objective: 'Search for more Q1 events in New York.', opportunityId: null, opportunityCreateIndex: null, inputRefs: [] });
  const run = async (state: ProjectState) => {
    const completed: Array<{ nextTasks?: unknown[] }> = [];
    const requests: Array<{ messages: AnthropicMessage[] }> = [];
    await dispatchClaimedTask(claim('lead'), {
      repository: stubRepository(state, completed), now: fixedNow,
      client: scriptedClient([response([scoutTask]), response([toolUse('done', 'completeTask', finalInput)])], requests),
    });
    return { completed, result: resultFor(requests, 'scout') };
  };

  // Discover allows two Scout passes. Two in this stage (from another run) use them up.
  const used = await run(projectState('discover', { tasks: [task({ runId: 'run_other' }), task({ runId: 'run_other', status: 'running' })] }));
  assert.match(String(used.result?.content), /Scout has used all 2 research passes for the Discover stage/);

  // A Scout pass from before the project entered this stage does not count.
  const earlier = await run(projectState('discover', { stageEnteredAt: '2026-09-28T13:00:00.000Z', tasks: [task({}), task({})] }));
  assert.equal(earlier.result?.is_error, undefined);
  assert.equal(earlier.completed[0].nextTasks?.length, 1);

  // A failed pass does not count either.
  const failed = await run(projectState('discover', { tasks: [task({ status: 'failed' }), task({})] }));
  assert.equal(failed.completed[0].nextTasks?.length, 1);

  // The stage task total applies across all of the project's runs.
  const full = await run(projectState('discover', { tasks: Array.from({ length: 12 }, () => task({ assignedRole: 'lead', runId: 'run_other' })) }));
  assert.match(String(full.result?.content), /The Discover stage reached its limit of 12 tasks/);
});

test('without a project, the per-run limits still apply', async () => {
  const completed: Array<{ nextTasks?: unknown[] }> = [];
  const requests: Array<{ messages: AnthropicMessage[] }> = [];
  const opportunities = ['opp_a', 'opp_b'].map(opportunity);
  await dispatchClaimedTask(claim('lead', opportunities, null), {
    repository: stubRepository(projectState('engage'), completed), now: fixedNow,
    client: scriptedClient([response([partnershipsTask('t1', 'opp_a'), partnershipsTask('t2', 'opp_b')]), response([toolUse('done', 'completeTask', finalInput)])], requests),
  });
  assert.equal(completed[0].nextTasks?.length, 1);
  assert.match(String(resultFor(requests, 't2')?.content), /This run reached its follow-up task limit/);
  const readProject = await (async () => {
    const r: Array<{ messages: AnthropicMessage[] }> = [];
    await dispatchClaimedTask(claim('lead', [], null), {
      repository: stubRepository(projectState('engage'), []), now: fixedNow,
      client: scriptedClient([response([toolUse('read', 'readProject', {})]), response([toolUse('done', 'completeTask', finalInput)])], r),
    });
    return resultFor(r, 'read');
  })();
  assert.match(String(readProject?.content), /not part of a project/);
});

test('advanceStage fails when exit criteria are not met, and stages the move when they are', async () => {
  const attempt = async (state: ProjectState) => {
    const completed: Array<{ stageAdvance?: { projectId: string; toStage: string; expectedStage: string } }> = [];
    const requests: Array<{ messages: AnthropicMessage[] }> = [];
    await dispatchClaimedTask(claim('lead'), {
      repository: stubRepository(state, completed), now: fixedNow,
      client: scriptedClient([response([toolUse('advance', 'advanceStage', { toStage: 'discover' })]), response([toolUse('done', 'completeTask', finalInput)])], requests),
    });
    return { completion: completed[0], result: resultFor(requests, 'advance') };
  };

  const blocked = await attempt(projectState('intake', { brief: null }));
  assert.equal(blocked.result?.is_error, true);
  assert.match(String(blocked.result?.content), /Intake is not finished: Save a brief with the audience, regions and date window\./);
  assert.equal(blocked.completion.stageAdvance, undefined);

  const skipping = await attempt(projectState('discover'));
  assert.match(String(skipping.result?.content), /The next stage is Qualify \(qualify\); stages move one at a time/);

  const ready = await attempt(projectState('intake'));
  assert.equal(ready.result?.is_error, undefined);
  assert.equal(ready.completion.stageAdvance?.toStage, 'discover');
  assert.equal(ready.completion.stageAdvance?.expectedStage, 'intake');
  assert.equal(ready.completion.stageAdvance?.projectId, 'project_1');
});

test('askUser makes the task wait for input and blocks other work in the same decision', async () => {
  const completed: Array<{ waitForUser?: { question: string }; runStatus?: string; nextTasks?: unknown[] }> = [];
  const requests: Array<{ messages: AnthropicMessage[] }> = [];
  const question = 'What is the most you can spend on a single sponsorship?';
  await dispatchClaimedTask(claim('lead', [opportunity('opp_a')]), {
    repository: stubRepository(projectState('qualify'), completed), now: fixedNow,
    client: scriptedClient([
      response([toolUse('ask', 'askUser', { question })]),
      response([partnershipsTask('after', 'opp_a')]),
      response([toolUse('done', 'completeTask', { ...finalInput, nextRecommendedAction: 'wait' })]),
    ], requests),
  });
  assert.deepEqual(completed[0].waitForUser, { question, options: [] });
  assert.equal(completed[0].runStatus, 'waiting_input');
  assert.equal(completed[0].nextTasks?.length ?? 0, 0);
  assert.match(String(resultFor(requests, 'after')?.content), /You asked the user a question/);
});

test('the Lead sees its project stage, limits and exit criteria in task context', async () => {
  const requests: Array<{ messages: AnthropicMessage[] }> = [];
  await dispatchClaimedTask(claim('lead'), {
    repository: stubRepository(projectState('intake'), []), now: fixedNow,
    client: scriptedClient([response([toolUse('done', 'completeTask', finalInput)])], requests),
  });
  const context = String(requests[0].messages[0].content);
  assert.match(context, /"stage":\{"id":"intake","name":"Intake","allowedRoles":\["lead"\]/);
  assert.match(context, /"exitCriteria":\[\{"id":"brief_ready","met":true/);
});

// --- Committed through the real repository ----------------------------------

function useTemporaryDatabase(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'stage-limits-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const workspaceId = createGuestSession().workspaceId;
  saveBrief(workspaceId, brief, 0);
  const project = createProject(workspaceId, { playbookId: SPONSOR_PLAYBOOK.id, goal: 'Sponsor 3 AI infra events in SF in Q1', budget: { amount: 15000, currency: 'USD' } });
  createRun(workspaceId, { projectId: project.id, idempotencyKey: `run-${project.id}` });
  const lease = claimNextTask('worker-stage');
  assert.ok(lease);
  return { workspaceId, project, lease };
}

test('a staged stage move commits atomically with the task', async (t) => {
  const { workspaceId, project, lease } = useTemporaryDatabase(t);
  await dispatchClaimedTask(lease, {
    repository: { completeAgentTask, failTask: () => undefined }, now: fixedNow,
    client: scriptedClient([response([toolUse('advance', 'advanceStage', { toStage: 'discover' })]), response([toolUse('done', 'completeTask', finalInput)])]),
  });
  assert.equal(readProject(workspaceId, project.id).stage, 'discover');
  const snapshot = readWorkspaceSnapshot(workspaceId);
  assert.ok(snapshot.events.some(event => event.kind === 'project.stage_advanced' && event.message === 'The project moved from intake to discover.'));
  assert.equal(snapshot.tasks.find(item => item.id === lease.id)?.status, 'succeeded');
});

test('a stage move that is no longer valid at commit is recorded, not applied twice', async (t) => {
  const { workspaceId, project, lease } = useTemporaryDatabase(t);
  const client = scriptedClient([response([toolUse('advance', 'advanceStage', { toStage: 'discover' })])]);
  const original = client.createMessage.bind(client);
  client.createMessage = async input => {
    // Someone else advances the project while the Lead is still working.
    if (input.messages.length > 1) { advanceProjectStage(workspaceId, project.id, { toStage: 'discover' }); return response([toolUse('done', 'completeTask', finalInput)]); }
    return original(input);
  };
  await dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: () => undefined }, client, now: fixedNow });
  assert.equal(readProject(workspaceId, project.id).stage, 'discover');
  const snapshot = readWorkspaceSnapshot(workspaceId);
  assert.ok(snapshot.events.some(event => event.kind === 'project.stage_blocked' && /changed stage/.test(event.message)));
  assert.equal(snapshot.tasks.find(item => item.id === lease.id)?.status, 'succeeded', 'the task still succeeds');
});

test('askUser leaves the task and run waiting, with the question on the timeline', async (t) => {
  const { workspaceId, lease } = useTemporaryDatabase(t);
  const question = 'Should we prioritize San Francisco or New York for the first event?';
  await dispatchClaimedTask(lease, {
    repository: { completeAgentTask, failTask: () => undefined }, now: fixedNow,
    client: scriptedClient([response([toolUse('ask', 'askUser', { question })]), response([toolUse('done', 'completeTask', { ...finalInput, nextRecommendedAction: 'wait' })])]),
  });
  const snapshot = readWorkspaceSnapshot(workspaceId);
  assert.equal(snapshot.tasks.find(item => item.id === lease.id)?.status, 'waiting_input');
  assert.equal(snapshot.runs.find(item => item.id === lease.runId)?.status, 'waiting_input');
  const asked = snapshot.events.find(event => event.kind === 'user.question');
  assert.equal(asked?.message, question);
  assert.equal(asked?.metadata.answered, false);
  assert.equal(claimNextTask('worker-other'), null, 'a waiting task is not handed to another worker');
});
