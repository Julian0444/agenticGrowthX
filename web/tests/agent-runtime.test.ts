import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import type { AgentTask, AgentTimelineEvent, WorkspaceAgentRole, WorkspaceOpportunity } from '../lib/contracts/agent-workspace';
import { dispatchClaimedTask } from '../lib/server/agents/dispatcher';
import { getEventDetail, searchEvents } from '../lib/server/dataset-repository';
import { AgentModelConfigurationError, AgentModelRequestError, AnthropicModelClient, type AnthropicMessage, type AnthropicResponse } from '../lib/server/agents/model-client';
import { getRoleDefinition } from '../lib/server/agents/roles';
import type { AgentRuntimeRepository } from '../lib/server/agents/runtime';
import { overBudgetSponsorshipScenario, type OverBudgetSponsorshipScenario } from '../lib/server/agents/fixtures/sponsorship-scenarios';
import { closeDatabase } from '@growthx/storage';
import {
  claimNextTask,
  completeAgentTask,
  createDemoSession,
  createOpportunity,
  createRun,
  readWorkspaceSnapshot,
  saveBrief,
} from '../lib/server/workspace/repository';

const brief: ResearchBrief = {
  company: 'Example Co', website: 'https://example.com', objective: 'partnerships', audience: 'Infrastructure founders',
  topics: 'AI infrastructure', geography: 'San Francisco', from: '2026-10-01', to: '2026-12-31',
  budget: '2000', currency: 'USD', constraints: '',
};

function response(content: AnthropicResponse['content'], stop_reason = 'tool_use'): AnthropicResponse {
  return { id: 'msg_test', type: 'message', role: 'assistant', model: 'test-model', content, stop_reason };
}

function toolUse(id: string, name: string, input: unknown) {
  return { type: 'tool_use' as const, id, name, input };
}

const finalInput = {
  summary: 'Reviewed the assigned work and selected the next action.',
  findings: ['Current evidence remains linked to its source.'],
  confidence: 'medium',
  blockers: [],
  nextRecommendedAction: 'research',
};

// Fixed clock matching the fixtures, so "upcoming" catalog results do not drift with real time.
const fixedNow = () => new Date('2026-09-28T12:00:00.000Z');

function claim(role: WorkspaceAgentRole = 'lead', opportunityId: string | null = null) {
  const task: AgentTask = {
    id: 'task_test', runId: 'run_test', opportunityId, assignedRole: role,
    objective: 'Review the current brief and determine useful next work.', status: 'running',
    inputRefs: ['brief:1'], resultRefs: [], result: null, attempts: 1,
    createdAt: '2026-09-28T12:00:00.000Z', updatedAt: '2026-09-28T12:00:00.000Z',
  };
  return {
    ...task,
    workspaceId: 'workspace_test', leaseOwner: 'worker_test', leaseUntil: '2026-09-28T12:05:00.000Z',
    run: { id: 'run_test', status: 'running' as const, briefVersion: 1, opportunityId, error: null, createdAt: task.createdAt, updatedAt: task.updatedAt },
    brief, briefVersion: 1, opportunity: null, opportunities: [], runTasks: [task], runEvents: [], draft: null,
  };
}

function repositoryStub(captures: {
  completed?: unknown[];
  failures?: Array<{ error: string; retryable?: boolean }>;
} = {}): AgentRuntimeRepository {
  return {
    completeAgentTask: (input) => { captures.completed?.push(input); return undefined; },
    failTask: (_workspaceId, _taskId, _workerId, error, retryable) => { captures.failures?.push({ error, retryable }); return undefined; },
    readCompanyBrand: () => null,
  };
}

function scriptedClient(responses: AnthropicResponse[], requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = []) {
  return {
    model: 'test-model',
    async createMessage(input: { messages: AnthropicMessage[]; tools: unknown[] }) {
      requests.push(input);
      const next = responses.shift();
      if (!next) throw new Error('Scripted model exhausted.');
      return next;
    },
  } as unknown as AnthropicModelClient;
}

test('each role receives only its bounded tool allowlist', () => {
  const names = (role: WorkspaceAgentRole) => getRoleDefinition(role).tools.map(item => item.name);
  assert.ok(names('lead').includes('proposePlan'));
  assert.ok(names('scout').includes('searchCatalog'));
  assert.ok(names('partnerships').includes('draftOutreach'));
  assert.ok(names('producer').includes('proposeDraftRevision'));
  assert.ok(!names('lead').includes('searchCatalog'));
  assert.ok(!names('scout').includes('proposeDraftRevision'));
  assert.ok(!names('partnerships').includes('proposePlan'));
  for (const tool of ['readProject', 'advanceStage', 'askUser']) {
    assert.ok(names('lead').includes(tool), `lead has ${tool}`);
    for (const role of ['scout', 'partnerships', 'producer'] as const) assert.ok(!names(role).includes(tool), `${role} lacks ${tool}`);
  }
  for (const role of ['lead', 'scout', 'partnerships', 'producer'] as const) {
    assert.ok(names(role).includes('completeTask'));
  }
});

test('dispatcher returns an error tool result for unauthorized tools and rejects invalid arguments', async () => {
  const captures = { completed: [] as unknown[] };
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  const client = scriptedClient([
    response([toolUse('bad-role-tool', 'searchCatalog', { q: 'AI', from: '', to: '', country: '', city: '' })]),
    response([toolUse('bad-args', 'createTask', {})]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ], requests);
  await dispatchClaimedTask(claim('lead'), { repository: repositoryStub(captures), client });
  const toolResults = requests[2].messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []);
  assert.ok(toolResults.some(block => block.type === 'tool_result' && block.is_error === true && block.tool_use_id === 'bad-args'));
  assert.equal(captures.completed.length, 1);
  const completion = captures.completed[0] as { nextTasks?: unknown[] };
  assert.equal(completion.nextTasks?.length ?? 0, 0);
});

test('strict tool schemas sent to Anthropic keep minItems at 0 or 1 and the bound is checked locally', async () => {
  const minItemsAbove1 = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(minItemsAbove1);
    if (!value || typeof value !== 'object') return false;
    const record = value as Record<string, unknown>;
    return (typeof record.minItems === 'number' && record.minItems > 1) || Object.values(record).some(minItemsAbove1);
  };
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  const client = scriptedClient([
    response([toolUse('one-option', 'askUser', { question: 'Which city should the event be in?', options: [{ label: 'SF', answer: 'San Francisco' }] })]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ], requests);
  await dispatchClaimedTask(claim('lead'), { repository: repositoryStub(), client });
  assert.ok(minItemsAbove1(getRoleDefinition('lead').tools), 'askUser still declares at least two options');
  assert.equal(minItemsAbove1(requests[0].tools), false);
  const toolResults = requests[1].messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []);
  assert.ok(toolResults.some(block => block.type === 'tool_result' && block.is_error === true && block.tool_use_id === 'one-option'));
});

test('a model that answers in prose is reminded once to finish with completeTask', async () => {
  const prose = { type: 'text' as const, text: 'The project is in Discover, so I will not create an event yet.' };
  const captures = { completed: [] as unknown[] };
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  await dispatchClaimedTask(claim('lead'), {
    repository: repositoryStub(captures),
    client: scriptedClient([response([prose], 'end_turn'), response([toolUse('done', 'completeTask', finalInput)])], requests),
  });
  assert.equal(captures.completed.length, 1);
  assert.match(String(requests[1].messages.at(-1)?.content), /completeTask/);

  const failures: Array<{ error: string; retryable?: boolean }> = [];
  await assert.rejects(dispatchClaimedTask(claim('lead'), {
    repository: repositoryStub({ failures }),
    client: scriptedClient([response([prose], 'end_turn'), response([prose], 'end_turn')]),
  }), /without calling completeTask \(stop reason: end_turn\)/);
  assert.equal(failures.length, 1);
});

test('dispatcher caps model tool calls and records a non-retryable limit failure', async () => {
  const failures: Array<{ error: string; retryable?: boolean }> = [];
  const tooMany = Array.from({ length: 11 }, (_, index) => toolUse(`read-${index}`, 'readBrief', {}));
  // The agent ignores the warning and keeps calling tools after its budget is spent.
  const client = scriptedClient([response(tooMany), response([toolUse('again', 'readBrief', {})])]);
  await assert.rejects(dispatchClaimedTask(claim('lead'), { repository: repositoryStub({ failures }), client }), /limit of 10 tool calls/);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].retryable, false);
});

test('an agent that reaches its tool budget gets one turn to finish, so its work is saved', async () => {
  const captures = { completed: [] as unknown[] };
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  const tooMany = Array.from({ length: 11 }, (_, index) => toolUse(`read-${index}`, 'readBrief', {}));
  const client = scriptedClient([response(tooMany), response([toolUse('done', 'completeTask', finalInput)])], requests);
  await dispatchClaimedTask(claim('lead'), { repository: repositoryStub(captures), client });
  assert.equal(captures.completed.length, 1, 'the task completes instead of failing');
  const blocks = requests[1].messages.at(-1)!.content as Array<{ type: string; tool_use_id?: string; is_error?: boolean; content?: string; text?: string }>;
  assert.equal(blocks.filter(block => block.type === 'tool_result' && !block.is_error).length, 10, 'calls within the budget run');
  assert.match(String(blocks.find(block => block.tool_use_id === 'read-10')?.content), /budget for this task is used up/);
  assert.ok(blocks.some(block => block.type === 'text' && /Call completeTask now/.test(block.text ?? '')));
});

test('dispatcher grants one bounded correction when a final result violates its schema', async () => {
  const captures = { completed: [] as unknown[] };
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  const malformed = { ...finalInput, findings: [{ detail: 'Evidence is not a plain string.' }] };
  const client = scriptedClient([
    response([toolUse('bad-final', 'completeTask', malformed)]),
    response([toolUse('good-final', 'completeTask', finalInput)]),
  ], requests);
  await dispatchClaimedTask(claim('lead'), { repository: repositoryStub(captures), client });
  assert.equal(captures.completed.length, 1);
  assert.equal(requests.length, 2);
  const correction = requests[1].messages.at(-1)?.content;
  assert.ok(Array.isArray(correction) && correction.some(block => block.type === 'tool_result' && block.is_error));
});

test('Scout receives its larger bounded budget to search and inspect candidates', async () => {
  const captures = { completed: [] as unknown[] };
  const calls = [
    toolUse('search', 'searchCatalog', { q: 'zzzxqvnonmatchingevent', from: '', to: '', country: '', city: '' }),
    ...Array.from({ length: 13 }, (_, index) => toolUse(`brief-${index}`, 'readBrief', {})),
  ];
  const client = scriptedClient([response(calls), response([toolUse('done', 'completeTask', finalInput)])]);
  await dispatchClaimedTask(claim('scout'), { repository: repositoryStub(captures), client });
  assert.equal(captures.completed.length, 1);
  const completion = captures.completed[0] as { events?: Array<{ kind: string }>; nextTasks?: Array<{ assignedRole: string }> };
  assert.ok(completion.events?.some(event => event.kind === 'catalog_search'));
  assert.equal(completion.nextTasks?.length, 1);
  assert.equal(completion.nextTasks?.[0]?.assignedRole, 'lead');
});

test('Scout country aliases are normalized to the catalog country labels', async () => {
  const captures = { completed: [] as unknown[] };
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  const client = scriptedClient([
    response([toolUse('search', 'searchCatalog', {
      q: 'AI', from: '2026-10-01', to: '2026-12-31', country: 'US', city: 'San Francisco',
    })]),
    response([toolUse('search-again', 'searchCatalog', {
      q: 'MLOps', from: '2026-10-01', to: '2026-12-31', country: '', city: 'San Francisco',
    })]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ], requests);
  await dispatchClaimedTask(claim('scout'), { repository: repositoryStub(captures), client, now: fixedNow });
  const completion = captures.completed[0] as { events?: Array<{ kind: string; metadata: Record<string, unknown> }> };
  const searchEvents =completion.events?.filter(event => event.kind === 'catalog_search') ?? [];
  const searchEvent = searchEvents[0];
  assert.equal(searchEvent?.metadata.country, 'United States');
  assert.equal(searchEvent?.metadata.returned, 1);
  assert.equal(searchEvents.length, 1, 'one Scout task performs at most one catalog query');
  const repeatedSearchResult = requests[2].messages.at(-1)?.content;
  assert.ok(Array.isArray(repeatedSearchResult) && JSON.stringify(repeatedSearchResult).includes('FLOCK - The Autonomous-Ops Summit'));
});

test('Lead follow-ups keep a run queued for the next role instead of marking it complete', async () => {
  const captures = { completed: [] as unknown[] };
  const client = scriptedClient([
    response([toolUse('scout', 'createTask', {
      assignedRole: 'scout', objective: 'Search the catalog for relevant events.', opportunityId: null,
      opportunityCreateIndex: null, inputRefs: ['brief:1'],
    })]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ]);
  await dispatchClaimedTask(claim('lead'), { repository: repositoryStub(captures), client });
  const completion = captures.completed[0] as { runStatus?: string; nextTasks?: Array<{ assignedRole: string }> };
  assert.equal(completion.runStatus, 'queued');
  assert.equal(completion.nextTasks?.[0]?.assignedRole, 'scout');
});

test('Lead cannot schedule another Scout after one Scout pass succeeded in the run', async () => {
  const base = claim('lead');
  const priorScout: AgentTask = {
    ...base.runTasks[0], id: 'task_scout_done', assignedRole: 'scout', status: 'succeeded',
    objective: 'Search the event catalog once.',
  };
  const leased = { ...base, runTasks: [priorScout, base] };
  const captures = { completed: [] as unknown[] };
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  const client = scriptedClient([
    response([toolUse('scout-again', 'createTask', {
      assignedRole: 'scout', objective: 'Search for more events on the open web.', opportunityId: null,
      opportunityCreateIndex: null, inputRefs: ['brief:1'],
    })]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ], requests);
  await dispatchClaimedTask(leased, { repository: repositoryStub(captures), client });
  const blockedResult = requests[1].messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []);
  assert.ok(blockedResult.some(block => block.type === 'tool_result' && block.is_error === true && String(block.content).includes('one catalog research pass')));
  const completion = captures.completed[0] as { nextTasks?: unknown[] };
  assert.equal(completion.nextTasks?.length ?? 0, 0);
});

test('Partnerships reads the persisted reply and queues a Lead replanning task', async () => {
  const opportunity: WorkspaceOpportunity = {
    id: 'opp_sim', catalogEventId: null, title: 'Demo event', state: 'planned', action: 'sponsor', fit: 70,
    rationale: 'Under review.', evidenceIds: [], createdAt: '2026-09-28T12:00:00.000Z', updatedAt: '2026-09-28T12:00:00.000Z',
  };
  const inbound: AgentTimelineEvent = {
    id: 'evt_reply', runId: 'run_test', opportunityId: opportunity.id, role: 'system', kind: 'inbound.simulated',
    message: 'A simulated organizer reply was received.',
    metadata: { messageId: 'demo-reply-1', replyId: 'reply_record', message: 'Sponsorship is $5,000; the workshop price is still unknown.', simulated: true },
    createdAt: '2026-09-28T12:01:00.000Z',
  };
  const base = claim('partnerships', opportunity.id);
  const leased = { ...base, opportunity, opportunities: [opportunity], runEvents: [inbound] };
  const captures = { completed: [] as unknown[] };
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  const client = scriptedClient([
    response([toolUse('read-reply', 'readInboundReply', {})]),
    response([toolUse('summary', 'saveReplySummary', {
      messageId: 'demo-reply-1', summary: 'The reply offers sponsorship at $5,000; workshop pricing remains unknown.',
      confirmedFacts: ['The simulated sponsorship offer is $5,000.'], unknowns: ['Workshop price is unknown.'], simulated: true,
    })]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ], requests);
  await dispatchClaimedTask(leased, { repository: repositoryStub(captures), client });
  const replyToolResults = requests[1].messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []);
  assert.ok(replyToolResults.some(block => block.type === 'tool_result' && String(block.content).includes('Sponsorship is $5,000')));
  const completion = captures.completed[0] as { runStatus?: string; nextTasks?: Array<{ assignedRole: string; opportunityId: string | null }> };
  assert.equal(completion.runStatus, 'queued');
  assert.equal(completion.nextTasks?.[0]?.assignedRole, 'lead');
  assert.equal(completion.nextTasks?.[0]?.opportunityId, opportunity.id);
});

async function assertOverBudgetReplan(scenario: OverBudgetSponsorshipScenario) {
  const opportunity: WorkspaceOpportunity = {
    id: 'opp_reply_plan', catalogEventId: null, title: 'Demo event', state: 'needs_review', action: 'research', fit: null,
    rationale: 'Awaiting organizer details.', evidenceIds: [], createdAt: '2026-09-28T12:00:00.000Z', updatedAt: '2026-09-28T12:00:00.000Z',
  };
  const inbound: AgentTimelineEvent = {
    id: 'evt_reply_plan', runId: 'run_test', opportunityId: opportunity.id, role: 'system', kind: 'inbound.simulated',
    message: 'A simulated organizer reply was received.',
    metadata: { messageId: scenario.messageId, message: scenario.replyMessage, simulated: true },
    createdAt: '2026-09-28T12:01:00.000Z',
  };
  const interpreted: AgentTimelineEvent = {
    id: 'evt_reply_interpreted', runId: 'run_test', opportunityId: opportunity.id, role: 'partnerships', kind: 'reply_interpreted',
    message: 'Sponsorship exceeds budget; workshop pricing is unknown.',
    metadata: { summary: { messageId: scenario.messageId, summary: scenario.replySummary, confirmedFacts: scenario.confirmedFacts, unknowns: scenario.unknowns, simulated: true } },
    createdAt: '2026-09-28T12:02:00.000Z',
  };
  const base = claim('lead', opportunity.id);
  const priorPartnerships: AgentTask = {
    ...base.runTasks[0], id: 'task_partnerships_done', assignedRole: 'partnerships', status: 'succeeded',
    objective: 'Interpret organizer reply.', result: { toolCalls: { replySummaries: [{ messageId: scenario.messageId }] } },
  };
  const leased = {
    ...base, brief: { ...brief, budget: String(scenario.budget), currency: scenario.currency },
    opportunity, opportunities: [opportunity], runTasks: [priorPartnerships, base], runEvents: [inbound, interpreted],
  };
  const captures = { completed: [] as unknown[] };
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  const client = scriptedClient([
    response([toolUse('repeat-partnerships', 'createTask', {
      assignedRole: 'partnerships', objective: 'Ask the organizer again for workshop pricing.', opportunityId: null,
      opportunityCreateIndex: null, inputRefs: [scenario.messageId],
    })]),
    response([
      toolUse('provisional-plan', 'proposePlan', {
        opportunityId: opportunity.id, action: 'research', state: 'needs_review', fit: null,
        rationale: scenario.provisionalRationale, evidenceIds: [],
      }),
      toolUse('producer', 'createTask', {
        assignedRole: 'producer', objective: 'Prepare a private nonbinding concept from the useful organizer reply.', opportunityId: opportunity.id,
        opportunityCreateIndex: null, inputRefs: [scenario.messageId],
      }),
    ]),
    response([toolUse('done', 'completeTask', { ...finalInput, nextRecommendedAction: 'produce' })]),
  ], requests);
  await dispatchClaimedTask(leased, { repository: repositoryStub(captures), client });
  // The amounts reach the Lead through task context (brief and reply), not through its prompt.
  const taskContext = String(requests[0].messages[0].content);
  assert.ok(taskContext.includes(`"budget":"${scenario.budget}"`));
  assert.ok(taskContext.includes(scenario.replySummary));
  const rejectedPartnerships = requests[1].messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []);
  assert.ok(rejectedPartnerships.some(block => block.type === 'tool_result' && block.is_error === true && String(block.content).includes('already interpreted the current inbound reply')));
  const completion = captures.completed[0] as { nextTasks?: Array<{ assignedRole: string }>; opportunityUpdate?: { patch?: { rationale?: string } }; runStatus?: string };
  assert.equal(completion.runStatus, 'queued');
  assert.equal(completion.nextTasks?.length, 1);
  assert.equal(completion.nextTasks?.[0]?.assignedRole, 'producer');
  assert.equal(completion.opportunityUpdate?.patch?.rationale, scenario.provisionalRationale);
  assert.match(completion.opportunityUpdate?.patch?.rationale ?? '', /workshop price remains unknown/i);
}

test('Lead uses an interpreted over-budget reply to plan provisionally and schedule Producer, not Partnerships again', async () => {
  await assertOverBudgetReplan(overBudgetSponsorshipScenario({ sponsorshipOffer: 5000, budget: 2000 }));
});

test('the over-budget replan is not tied to one set of amounts ($8k offer vs $3k budget)', async () => {
  const scenario = overBudgetSponsorshipScenario({ sponsorshipOffer: 8000, budget: 3000 });
  assert.match(scenario.provisionalRationale, /\$8,000 sponsorship exceeds the \$3,000 budget/);
  await assertOverBudgetReplan(scenario);
});

test('role prompts describe behavior, not demo scenarios', () => {
  for (const role of ['lead', 'scout', 'partnerships', 'producer'] as const) {
    const system = getRoleDefinition(role).system;
    assert.doesNotMatch(system, /\$\s?\d|USD\s?\d|\d[\d,]*\s?(?:USD|dollars)/i, `${role} prompt must not hard-code amounts`);
  }
  const lead = getRoleDefinition('lead').system;
  assert.ok(lead.includes('When a known cost exceeds the budget, mark it over budget and propose alternatives; keep unknown costs unknown.'));
});

test('Producer may finish without a draft when the assigned opportunity has no grounding evidence', async () => {
  const opportunity: WorkspaceOpportunity = {
    id: 'opp_no_grounding', catalogEventId: null, title: 'Unverified concept', state: 'needs_review', action: 'research', fit: null,
    rationale: 'Awaiting evidence.', evidenceIds: [], createdAt: '2026-09-28T12:00:00.000Z', updatedAt: '2026-09-28T12:00:00.000Z',
  };
  const base = claim('producer', opportunity.id);
  const leased = { ...base, opportunity, opportunities: [opportunity] };
  const captures = { completed: [] as unknown[] };
  const client = scriptedClient([
    response([toolUse('plan', 'readPlan', { opportunityId: opportunity.id }), toolUse('claims', 'readClaims', {})]),
    response([toolUse('done', 'completeTask', { ...finalInput, blockers: ['No source evidence or useful organizer reply is available.'], nextRecommendedAction: 'wait' })]),
  ]);
  await dispatchClaimedTask(leased, { repository: repositoryStub(captures), client });
  const completion = captures.completed[0] as { draftRevision?: unknown; runStatus?: string };
  assert.equal(completion.draftRevision, undefined);
  assert.equal(completion.runStatus, 'waiting_input');
});

test('Producer can draft a private conditional concept from a useful simulated reply with unknowns left blank', async () => {
  const opportunity: WorkspaceOpportunity = {
    id: 'opp_conditional', catalogEventId: null, title: 'Demo event', state: 'needs_review', action: 'research', fit: null,
    rationale: 'Workshop option under review.', evidenceIds: [], createdAt: '2026-09-28T12:00:00.000Z', updatedAt: '2026-09-28T12:00:00.000Z',
  };
  const inbound: AgentTimelineEvent = {
    id: 'evt_conditional', runId: 'run_test', opportunityId: opportunity.id, role: 'system', kind: 'inbound.simulated',
    message: 'A simulated organizer reply was received.',
    metadata: { messageId: 'reply-conditional', message: 'Sponsorship is $5,000; the workshop price is still unknown.', simulated: true },
    createdAt: '2026-09-28T12:01:00.000Z',
  };
  const base = claim('producer', opportunity.id);
  const leased = { ...base, opportunity, opportunities: [opportunity], runEvents: [inbound] };
  const captures = { completed: [] as unknown[] };
  const client = scriptedClient([
    response([toolUse('plan', 'readPlan', { opportunityId: opportunity.id }), toolUse('claims', 'readClaims', {})]),
    response([toolUse('draft', 'proposeDraftRevision', {
      title: 'Conditional infrastructure workshop',
      description: 'A private, nonbinding workshop concept subject to organizer confirmation.',
      audience: 'Infrastructure founders', format: 'Conditional workshop', agenda: 'Welcome; practical discussion; next steps.',
      host: 'Example Co', cta: 'Request confirmed workshop details.', date: '', timezone: '', location: '',
      productionBrief: 'Private and nonbinding. Sponsorship is $5,000; workshop pricing is pending confirmation.',
      experience: {
        venue: 'To be confirmed with the organizer.', guests: 'Infrastructure founders.', atmosphere: 'Practical and focused.',
        artDirection: 'Follow the company brand.', foodAndDrink: 'Light refreshments.', budgetGuidance: 'Workshop pricing is unknown until quoted.',
      },
      coverImageUrl: '',
      sourceRefs: ['reply-conditional'],
    })]),
    response([toolUse('done', 'completeTask', { ...finalInput, nextRecommendedAction: 'produce' })]),
  ]);
  await dispatchClaimedTask(leased, { repository: repositoryStub(captures), client });
  const completion = captures.completed[0] as { draftRevision?: { fields: Record<string, unknown> } };
  assert.equal(completion.draftRevision?.fields.date, '');
  assert.equal(completion.draftRevision?.fields.timezone, '');
  assert.equal(completion.draftRevision?.fields.location, '');
  assert.match(String(completion.draftRevision?.fields.productionBrief), /pricing is pending/i);
});

test('Scout can stage no more than three evidence-backed opportunities per run', async () => {
  const filters = { q: '', from: '2026-10-01', to: '2030-12-31', country: '', city: '', scope: 'upcoming' as const, sector: 'tech' as const, page: 1, pageSize: 30 };
  const candidates = searchEvents(filters).events
    .map(event => ({ id: event.id, evidence: getEventDetail(event.id)?.evidence ?? [] }))
    .filter(event => event.evidence.length > 0)
    .slice(0, 4);
  assert.equal(candidates.length, 4, 'the checked-in catalog should provide four upcoming events with evidence');
  const captures = { completed: [] as unknown[] };
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  // Model calls can serialize tool use, so exercise the longest ordinary path
  // instead of batching all evidence and writes into single responses.
  const client = scriptedClient([
    response([toolUse('search', 'searchCatalog', { q: filters.q, from: filters.from, to: filters.to, country: filters.country, city: filters.city })]),
    ...candidates.slice(0, 3).map((event, index) => response([toolUse(`evidence-${index}`, 'getEventEvidence', { eventId: event.id })])),
    ...candidates.map((event, index) => response([toolUse(`save-${index}`, 'saveOpportunity', {
      catalogEventId: event.id, action: 'attend', rationale: 'This event is a possible audience fit.', evidenceIds: [event.evidence[0].id],
    })])),
    response([toolUse('lead-follow-up', 'requestTask', {
      assignedRole: 'lead', objective: 'Rank the scouted opportunities and choose the next useful action.', opportunityId: null,
      opportunityCreateIndex: 0, inputRefs: ['task_test'],
    })]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ], requests);
  await dispatchClaimedTask(claim('scout'), { repository: repositoryStub(captures), client });
  const completion = captures.completed[0] as { opportunityCreates?: Array<{ catalogEventId: string }> };
  assert.equal(completion.opportunityCreates?.length, 3);
  assert.equal(requests.length, 10, 'serial search, evidence, saves, follow-up, and finalization must complete');
  const saveResults = requests[8].messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []);
  assert.ok(saveResults.some(block => block.type === 'tool_result' && block.tool_use_id === 'save-3' && block.is_error === true));
});

test('stale model work persists its result but does not apply staged plan or follow-up tasks', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-runtime-stale-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    closeDatabase();
    rmSync(directory, { recursive: true, force: true });
  });

  const workspaceId = createDemoSession().workspaceId;
  saveBrief(workspaceId, brief, 0);
  const opportunity = createOpportunity(workspaceId, { title: 'Relevant event', rationale: 'Awaiting review.' });
  createRun(workspaceId, { opportunityId: opportunity.id, idempotencyKey: 'stale-runtime' });
  const lease = claimNextTask('worker-stale');
  assert.ok(lease);
  const client = {
    model: 'test-model',
    async createMessage(input: { messages: AnthropicMessage[] }) {
      if (input.messages.length === 1) {
        return response([toolUse('plan', 'proposePlan', {
          opportunityId: opportunity.id, action: 'sponsor', state: 'planned', fit: 80,
          rationale: 'The current evidence supports a sponsorship review.', evidenceIds: [],
        })]);
      }
      saveBrief(workspaceId, { ...brief, budget: '2500' }, 1);
      return response([toolUse('done', 'completeTask', finalInput)]);
    },
  } as unknown as AnthropicModelClient;
  await dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: () => undefined }, client });
  const snapshot = readWorkspaceSnapshot(workspaceId);
  assert.equal(snapshot.opportunities.find(item => item.id === opportunity.id)?.action, 'research');
  assert.ok(snapshot.events.some(event => event.kind === 'task.stale_result'));
  assert.equal(snapshot.tasks.some(task => task.objective.includes('follow-up')), false);
  assert.deepEqual(snapshot.tasks[0]?.result && (snapshot.tasks[0].result as { outcome?: unknown }).outcome, finalInput);
});

test('Anthropic configuration is explicit and requires the workspace ID before a worker can claim work', () => {
  assert.throws(() => new AnthropicModelClient({ apiKey: '', model: 'claude-sonnet-4-5', workspaceId: 'wrkspc_test' }), AgentModelConfigurationError);
  assert.throws(() => new AnthropicModelClient({ apiKey: 'key', model: '', workspaceId: 'wrkspc_test' }), AgentModelConfigurationError);
  assert.throws(() => new AnthropicModelClient({ apiKey: 'key', model: 'claude-sonnet-4-5' }), /ANTHROPIC_WORKSPACE_ID is required/);
});

test('Anthropic client leaves room for a full draft and refuses a tool call cut off at the output limit', async () => {
  let maxTokens: unknown;
  const client = new AnthropicModelClient({
    apiKey: 'key', model: 'claude-haiku-4-5', workspaceId: 'wrkspc_test',
    fetcher: async (_input, init) => {
      maxTokens = JSON.parse(String(init?.body)).max_tokens;
      return new Response(JSON.stringify(response([toolUse('cut', 'proposeDraftRevision', { title: 'Half' })], 'max_tokens')), { status: 200 });
    },
  });
  await assert.rejects(client.createMessage({ system: 'role', messages: [], tools: [] }), (error: unknown) => {
    assert.ok(error instanceof AgentModelRequestError);
    assert.match(error.message, /ANTHROPIC_MAX_TOKENS/);
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(maxTokens, 8_000);
});

test('Anthropic client adds workspace header and redacts credentials from provider errors', async () => {
  let observedHeaders: Headers | undefined;
  const client = new AnthropicModelClient({
    apiKey: 'secret-value', model: 'claude-sonnet-4-5', workspaceId: 'wrkspc_test',
    fetcher: async (_input, init) => {
      observedHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify({ error: { message: 'secret-value is not scoped to one workspace; use anthropic-workspace-id.' } }), { status: 400 });
    },
  });
  await assert.rejects(client.createMessage({ system: 'role', messages: [], tools: [] }), (error: unknown) => {
    assert.ok(error instanceof AgentModelRequestError);
    assert.match(error.message, /ANTHROPIC_WORKSPACE_ID/);
    assert.doesNotMatch(error.message, /secret-value/);
    return true;
  });
  assert.equal(observedHeaders?.get('anthropic-workspace-id'), 'wrkspc_test');
  assert.equal(observedHeaders?.get('x-api-key'), 'secret-value');
});

// --- A plan from a new brief, without a project --------------------------------------

const ownedConcept: WorkspaceOpportunity = {
  id: 'opp_owned', catalogEventId: null, title: 'Trace lab', state: 'proposal', action: 'host', fit: null,
  rationale: 'An owned workshop grounded in the brief.', evidenceIds: ['brief:1'], createdAt: '2026-09-28T12:00:00.000Z', updatedAt: '2026-09-28T12:00:00.000Z',
};
const ownedDraft = {
  title: 'Trace lab', description: 'A hands-on evening for engineers who run LLM features in production.',
  audience: 'Infrastructure founders', format: 'Workshop', agenda: 'Welcome; lab one; lab two; demos.',
  host: 'Example Co', cta: 'Request an invite', date: '', timezone: '', location: '',
  productionBrief: 'Date and venue are proposals until the user confirms them.',
  experience: {
    venue: 'A room for thirty with power at every table.', guests: 'Engineers who ship LLM features.', atmosphere: 'Practical and focused.',
    artDirection: 'An engineer at a laptop, editorial photography.', foodAndDrink: 'Light dinner.', budgetGuidance: 'Venue and catering are not quoted yet.',
  },
  coverImageUrl: '', sourceRefs: ['brief:1'],
};
const scoutHandoff = {
  assignedRole: 'scout', objective: 'Find existing events for infrastructure founders in San Francisco and one sponsorship worth an inquiry.',
  opportunityId: null, opportunityCreateIndex: null, inputRefs: ['brief:1'],
};
type StagedFollowUp = { assignedRole: string; objective: string };

test('without a project, the Scout handoff Producer stages is not replaced by a Lead review', async () => {
  const leased = { ...claim('producer', ownedConcept.id), opportunity: ownedConcept, opportunities: [ownedConcept] };
  const captures = { completed: [] as unknown[] };
  const client = scriptedClient([
    response([toolUse('draft', 'proposeDraftRevision', ownedDraft)]),
    response([toolUse('scout', 'requestTask', scoutHandoff)]),
    response([toolUse('done', 'completeTask', { ...finalInput, nextRecommendedAction: 'research' })]),
  ]);
  await dispatchClaimedTask(leased, { repository: repositoryStub(captures), client });
  const completion = captures.completed[0] as { draftRevision?: unknown; nextTasks?: StagedFollowUp[] };
  assert.ok(completion.draftRevision, 'the draft is saved');
  assert.deepEqual(completion.nextTasks?.map(task => task.assignedRole), ['scout'], 'the plan goes on to event research');
});

async function draftOwnedConcept(leased: Parameters<typeof dispatchClaimedTask>[0]): Promise<StagedFollowUp[]> {
  const captures = { completed: [] as unknown[] };
  const client = scriptedClient([
    response([toolUse('draft', 'proposeDraftRevision', ownedDraft)]),
    response([toolUse('done', 'completeTask', { ...finalInput, nextRecommendedAction: 'produce' })]),
  ]);
  await dispatchClaimedTask(leased, { repository: repositoryStub(captures), client });
  return (captures.completed[0] as { nextTasks: StagedFollowUp[] }).nextTasks;
}

test('a plan from a new brief goes on to Scout after the draft, whether or not Producer asks for it', async (t) => {
  const previous = process.env.SEARCH_PROVIDER;
  delete process.env.SEARCH_PROVIDER;
  t.after(() => { if (previous !== undefined) process.env.SEARCH_PROVIDER = previous; });
  const [next] = await draftOwnedConcept({ ...claim('producer', ownedConcept.id), opportunity: ownedConcept, opportunities: [ownedConcept] });
  assert.equal(next.assignedRole, 'scout', 'with no web search configured, the research catalog is searched');
  assert.match(next.objective, /Research existing events that fit the brief/);
});

test('a draft for a concept the plan already had, or a plan that already has found events, goes back to Lead', async () => {
  const older = { ...ownedConcept, createdAt: '2026-09-20T12:00:00.000Z', updatedAt: '2026-09-20T12:00:00.000Z' };
  const [developed] = await draftOwnedConcept({ ...claim('producer', older.id), opportunity: older, opportunities: [older] });
  assert.equal(developed.assignedRole, 'lead');
  assert.match(developed.objective, /tell the user what is ready/);
  assert.doesNotMatch(developed.objective, /stage exit criteria|promotion/, 'there is no project stage to advance');

  const found: WorkspaceOpportunity = { ...ownedConcept, id: 'opp_found', catalogEventId: 'evt_1', title: 'Infra Summit', action: 'sponsor', state: 'needs_review', evidenceIds: ['evt_1'] };
  const [reviewed] = await draftOwnedConcept({ ...claim('producer', ownedConcept.id), opportunity: ownedConcept, opportunities: [ownedConcept, found] });
  assert.equal(reviewed.assignedRole, 'lead');
});

test('with no brand look-up configured, agents are told so instead of being asked to wait for a brand', async (t) => {
  const previous = { taste: process.env.TASTE_API_KEY, search: process.env.SEARCH_PROVIDER };
  delete process.env.TASTE_API_KEY;
  delete process.env.SEARCH_PROVIDER;
  t.after(() => {
    if (previous.taste !== undefined) process.env.TASTE_API_KEY = previous.taste;
    if (previous.search !== undefined) process.env.SEARCH_PROVIDER = previous.search;
  });
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  const captures = { completed: [] as unknown[] };
  const client = scriptedClient([
    response([toolUse('brand', 'saveBrandAnalysis', { summary: 'Observability for teams that run LLM features.', eventStrategy: 'Small hands-on rooms for engineers who already ship.', audience: 'Platform engineers', avoid: 'Hype' })]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ], requests);
  await dispatchClaimedTask(claim('lead'), { repository: repositoryStub(captures), client });
  const context = String(requests[0].messages[0].content);
  assert.match(context, /"setup":\[/);
  assert.match(context, /Brand look-up is not configured on this deployment/);
  assert.match(context, /Web search is not configured on this deployment: Web Scout cannot search the open web/);
  const results = requests[1].messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []);
  const refused = results.find(block => block.type === 'tool_result' && block.tool_use_id === 'brand');
  assert.ok(refused && refused.type === 'tool_result' && refused.is_error === true);
  assert.match(String(refused.content), /Brand look-up is not configured/);
  assert.doesNotMatch(String(refused.content), /still being read/);
  assert.equal(captures.completed.length, 1, 'the task still finishes from the brief');
});

test('no role is offered the research tool that only served the removed example plan', () => {
  for (const role of ['lead', 'scout', 'web_scout', 'qualifier', 'prospector', 'partnerships', 'producer', 'campaign', 'analyst'] as const) {
    assert.ok(!getRoleDefinition(role).tools.some(item => item.name === 'readEventResearch'), role);
  }
});

test('a final result that runs long is cut to fit instead of discarding the finished task', async () => {
  const captures = { completed: [] as unknown[], failures: [] as Array<{ error: string; retryable?: boolean }> };
  const long = 'Budget line. '.repeat(60);
  const client = scriptedClient([
    response([toolUse('done', 'completeTask', {
      ...finalInput, summary: 'S'.repeat(1_500), findings: [long, ...Array.from({ length: 12 }, (_, index) => `Finding ${index}`)], blockers: ['B'.repeat(600)],
    })]),
  ]);
  await dispatchClaimedTask(claim('lead'), { repository: repositoryStub(captures), client });
  assert.equal(captures.failures.length, 0);
  const completion = captures.completed[0] as { result: { outcome: { summary: string; findings: string[]; blockers: string[] } } };
  const outcome = completion.result.outcome;
  assert.equal(outcome.summary.length, 1_200);
  assert.equal(outcome.findings.length, 10, 'extra findings are dropped');
  assert.equal(outcome.findings[0].length, 500);
  assert.ok(outcome.findings[0].endsWith('…'), 'a cut sentence says it was cut');
  assert.equal(outcome.blockers[0].length, 400);
});

test('a final result with a missing field or an unknown value is still rejected', async () => {
  const failures: Array<{ error: string; retryable?: boolean }> = [];
  const bad = { summary: 'Reviewed the work.', findings: [], confidence: 'certain', blockers: [], nextRecommendedAction: 'research' };
  const client = scriptedClient([response([toolUse('done', 'completeTask', bad)]), response([toolUse('again', 'completeTask', bad)])]);
  await assert.rejects(dispatchClaimedTask(claim('lead'), { repository: repositoryStub({ failures }), client }), /invalid final result after one correction/);
});

test('a tool input over a length bound is told the bound', async () => {
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  const client = scriptedClient([
    response([toolUse('long', 'createTask', { assignedRole: 'scout', objective: 'x'.repeat(5_000), opportunityId: null, opportunityCreateIndex: null, inputRefs: ['brief:1'] })]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ], requests);
  await dispatchClaimedTask(claim('lead'), { repository: repositoryStub({ completed: [] }), client });
  const results = requests[1].messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []);
  const refused = results.find(block => block.type === 'tool_result' && block.tool_use_id === 'long');
  assert.ok(refused && refused.type === 'tool_result' && refused.is_error === true);
  assert.match(String(refused.content), /input\.objective must be at most \d+ characters \(it has 5000\)/);
});

test('a keyword search that matches nothing shows the catalog events for the same place and dates', async () => {
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  const captures = { completed: [] as unknown[] };
  const client = scriptedClient([
    response([toolUse('search', 'searchCatalog', { q: 'zzzxqvnonmatchingevent', from: '2026-10-01', to: '2027-06-30', country: 'United Kingdom', city: 'London' })]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ], requests);
  await dispatchClaimedTask(claim('scout'), { repository: repositoryStub(captures), client, now: fixedNow });
  const results = requests[1].messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []);
  const block = results.find(item => item.type === 'tool_result' && item.tool_use_id === 'search');
  assert.ok(block && block.type === 'tool_result' && block.is_error !== true);
  const found = JSON.parse(String(block.content)) as { events: Array<{ city: string | null; startDate: string | null }>; note?: string };
  assert.ok(found.events.length > 0 && found.events.length <= 3, 'the catalog has London events in that window');
  assert.ok(found.events.every(event => /london/i.test(event.city ?? '')), 'place stays a constraint');
  assert.match(found.note ?? '', /No catalog event matched those keywords/);
  const completion = captures.completed[0] as { events?: Array<{ kind: string; message: string; metadata: Record<string, unknown> }> };
  const search = completion.events?.find(event => event.kind === 'catalog_search');
  assert.equal(search?.metadata.withoutKeywords, true);
  assert.match(search?.message ?? '', /none matched the keywords/);
});

test('a keyword search that matches keeps its own results, and a place with no events stays empty', async () => {
  const requests: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  const client = scriptedClient([
    response([toolUse('search', 'searchCatalog', { q: 'AI', from: '2026-10-01', to: '2026-12-31', country: 'US', city: 'San Francisco' })]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ], requests);
  await dispatchClaimedTask(claim('scout'), { repository: repositoryStub({ completed: [] }), client, now: fixedNow });
  const matched = JSON.parse(String((requests[1].messages.at(-1)?.content as unknown as Array<{ content: string }>)[0].content)) as { note?: string; totalReturned: number };
  assert.equal(matched.note, undefined);
  assert.ok(matched.totalReturned >= 1);

  const empty: Array<{ messages: AnthropicMessage[]; tools: unknown[] }> = [];
  const nowhere = scriptedClient([
    response([toolUse('search', 'searchCatalog', { q: 'AI', from: '2026-10-01', to: '2026-12-31', country: '', city: 'Zzyzx Nowhere' })]),
    response([toolUse('done', 'completeTask', finalInput)]),
  ], empty);
  await dispatchClaimedTask(claim('scout'), { repository: repositoryStub({ completed: [] }), client: nowhere, now: fixedNow });
  const none = JSON.parse(String((empty[1].messages.at(-1)?.content as unknown as Array<{ content: string }>)[0].content)) as { note?: string; totalReturned: number };
  assert.equal(none.totalReturned, 0, 'no event is invented for a place the catalog does not cover');
  assert.equal(none.note, undefined);
});
