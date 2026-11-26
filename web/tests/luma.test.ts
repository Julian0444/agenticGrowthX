import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database } from '@growthx/storage';
import type { EventDraftFields } from '../lib/contracts/agent-workspace';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { dispatchClaimedTask } from '../lib/server/agents/dispatcher';
import type { AnthropicMessage, AnthropicModelClient, AnthropicResponse } from '../lib/server/agents/model-client';
import { getRoleDefinition } from '../lib/server/agents/roles';
import { decideApproval, listApprovals, readExecution } from '../lib/server/approvals/store';
import type { ConfirmedFacts } from '../lib/server/campaigns/facts';
import { buildLumaPayload, zonedTimeToUtc } from '../lib/server/campaigns/luma-payload';
import { executeApproval } from '../lib/server/executor/executor';
import { FakeLumaProvider, HttpLumaProvider, LUMA_API, lumaProviderFromEnv } from '../lib/server/executor/providers/luma';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import {
  claimNextTask, completeAgentTask, createDraft, createGuestSession, createOpportunity, createProject, createRun, readWorkspaceSnapshot, saveBrief, updateDraft,
} from '../lib/server/workspace/repository';

const NOW = () => new Date('2026-10-01T12:00:00.000Z');
const facts = (overrides: Partial<ConfirmedFacts> = {}): ConfirmedFacts => ({
  opportunityId: 'opp', draftVersion: 2, title: 'Builders Dinner', date: '2026-11-20', location: 'Pier 27, San Francisco', startTime: '18:30', timezone: 'America/Los_Angeles',
  description: 'An evening for people shipping AI agents.', coverImageUrl: null, unconfirmed: { dates: [], venues: [] }, ...overrides,
});

// --- Payload (pure) ---------------------------------------------------------------

test('the Luma payload uses confirmed facts only: a missing date or time blocks it, the start converts to UTC, online events have no address', () => {
  const blockedDate = buildLumaPayload(facts({ date: null }));
  assert.equal(blockedDate.ok, false);
  assert.ok(!blockedDate.ok && blockedDate.missing.includes('a confirmed date'));
  const blockedTime = buildLumaPayload(facts({ startTime: null }));
  assert.ok(!blockedTime.ok && blockedTime.missing.some(item => /start time/.test(item)));
  const blockedZone = buildLumaPayload(facts({ timezone: null }));
  assert.ok(!blockedZone.ok && blockedZone.missing.includes('a confirmed time zone'));

  const built = buildLumaPayload(facts());
  assert.ok(built.ok);
  assert.deepEqual(built.payload, {
    name: 'Builders Dinner', start_at: '2026-11-21T02:30:00.000Z', end_at: '2026-11-21T05:00:00.000Z', timezone: 'America/Los_Angeles',
    description_md: 'An evening for people shipping AI agents.', geo_address_json: { type: 'manual', address: 'Pier 27, San Francisco' }, visibility: 'public',
  });
  for (const key of ['name', 'start_at', 'timezone']) assert.ok(key in built.payload, `required field ${key}`);
  const online = buildLumaPayload(facts({ location: 'Online (Zoom)' }));
  assert.ok(online.ok && !('geo_address_json' in online.payload));
  assert.equal(zonedTimeToUtc('2026-07-01', '18:00', 'America/Los_Angeles').toISOString(), '2026-07-02T01:00:00.000Z', 'daylight time');
  assert.equal(zonedTimeToUtc('2026-11-20', '09:00', 'Europe/Berlin').toISOString(), '2026-11-20T08:00:00.000Z');
});

// --- Agent and executor -------------------------------------------------------------

const brief: ResearchBrief = {
  company: 'Acme', website: 'https://acme.example', objective: 'awareness', audience: 'AI engineers', topics: 'AI agents', geography: 'San Francisco',
  from: '2026-10-01', to: '2027-03-31', budget: '8000', currency: 'USD', constraints: '',
};
const draft = (overrides: Partial<EventDraftFields> = {}): EventDraftFields => ({
  title: 'Builders Dinner', description: 'An evening for people shipping AI agents.', audience: 'AI engineers', format: 'Dinner', agenda: 'Talks, then dinner', host: 'Acme',
  cta: 'Request an invite', date: '2026-11-20T18:30', timezone: 'America/Los_Angeles', location: 'Pier 27, San Francisco', productionBrief: 'Seated dinner', sourceRefs: [], ...overrides,
});

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'luma-'));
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
  const project = createProject(workspaceId, { playbookId: 'host-v5', goal: 'Host a builders dinner', budget: { amount: 8000, currency: 'USD' } });
  database().prepare(`UPDATE projects SET stage = 'promote' WHERE id = ?`).run(project.id);
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  const opportunity = createOpportunity(workspaceId, { title: 'Builders Dinner', action: 'host', state: 'planned', rationale: 'Owned event.', evidenceIds: ['brief:1'] });
  return { workspaceId, project, opportunity };
}

const toolCall = (id: string, name: string, input: unknown) => ({ type: 'tool_use' as const, id, name, input });

async function prepare(workspaceId: string, projectId: string, opportunityId: string, key: string) {
  createRun(workspaceId, { idempotencyKey: key, initialRole: 'campaign', objective: 'Prepare the Luma page for the Builders Dinner.', projectId });
  const lease = claimNextTask(`worker-${key}`);
  assert.ok(lease && lease.assignedRole === 'campaign');
  const done = toolCall('done', 'completeTask', { summary: 'Prepared the page for approval.', findings: [], confidence: 'medium', blockers: ['Waiting for approval.'], nextRecommendedAction: 'wait' });
  const queue: AnthropicResponse['content'][] = [[toolCall('prep', 'prepareLumaEvent', { opportunityId, visibility: 'public' })], [done]];
  const requests: Array<{ messages: AnthropicMessage[] }> = [];
  const client = { model: 'test-model', async createMessage(input: { messages: AnthropicMessage[] }) { requests.push(input); return { id: 'm', type: 'message', role: 'assistant', model: 'test-model', content: queue.shift() ?? [done], stop_reason: 'tool_use' }; } } as unknown as AnthropicModelClient;
  await dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: () => undefined }, client, now: NOW });
  const result = requests.flatMap(request => request.messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []))
    .find(block => block.type === 'tool_result' && (block as unknown as { tool_use_id: string }).tool_use_id === 'prep') as unknown as { is_error?: boolean; content: string };
  return result;
}

test('Producer and Campaign Launcher can prepare a page; the tool refuses while facts are unconfirmed', async (t) => {
  for (const role of ['producer', 'campaign'] as const) assert.ok(getRoleDefinition(role).tools.some(item => item.name === 'prepareLumaEvent'), role);
  const { workspaceId, project, opportunity } = setup(t);
  const proposed = createDraft(workspaceId, opportunity.id, draft(), 'producer');
  const refused = await prepare(workspaceId, project.id, opportunity.id, 'unconfirmed');
  assert.equal(refused.is_error, true);
  assert.match(refused.content, /needs a confirmed date, a confirmed start time.*a confirmed time zone/);
  assert.equal(listApprovals(workspaceId).length, 0);

  updateDraft(workspaceId, proposed.id, 1, draft(), 'user');
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  const staged = await prepare(workspaceId, project.id, opportunity.id, 'confirmed');
  assert.notEqual(staged.is_error, true);
  const [approval] = listApprovals(workspaceId);
  assert.equal(approval.kind, 'publish_event');
  assert.equal(approval.status, 'pending');
  assert.equal((approval.payload as { luma: { start_at: string } }).luma.start_at, '2026-11-21T02:30:00.000Z');
  assert.ok(readWorkspaceSnapshot(workspaceId).events.some(item => item.kind === 'luma.approval_requested' && /Nothing is published until you approve it/.test(item.message)));
});

test('an approved page publishes once; a changed draft blocks it; the real provider stores the ID and URL on the timeline', async (t) => {
  const { workspaceId, project, opportunity } = setup(t);
  const proposed = createDraft(workspaceId, opportunity.id, draft(), 'producer');
  updateDraft(workspaceId, proposed.id, 1, draft(), 'user');
  await prepare(workspaceId, project.id, opportunity.id, 'first');
  const [first] = listApprovals(workspaceId);
  decideApproval(workspaceId, first.id, { decision: 'approved', decidedBy: 'user' }, NOW());
  assert.deepEqual(await executeApproval(workspaceId, first.id, { providers: { luma: null }, now: NOW }).then(result => result.outcome === 'refused' && result.reason), 'no_provider');

  // The user changes the date after approving: the old page must not publish.
  updateDraft(workspaceId, proposed.id, 2, draft({ date: '2026-11-27T18:30' }), 'user');
  const fake = new FakeLumaProvider();
  const stale = await executeApproval(workspaceId, first.id, { providers: { luma: fake }, now: NOW });
  assert.deepEqual(stale.outcome === 'refused' && stale.reason, 'payload_changed');
  assert.equal(fake.created.length, 0);

  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  await prepare(workspaceId, project.id, opportunity.id, 'second');
  const second = listApprovals(workspaceId, { status: 'pending' })[0];
  decideApproval(workspaceId, second.id, { decision: 'approved', decidedBy: 'user' }, NOW());
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetcher = (async (url: URL | RequestInfo, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return String(url).includes('/v1/events/create') ? Response.json({ id: 'evt-AbC123' }) : Response.json({ event: { url: 'https://luma.com/builders-dinner' } });
  }) as typeof fetch;
  const luma = new HttpLumaProvider('secret-luma-key', 'Acme events', fetcher);
  const published = await executeApproval(workspaceId, second.id, { providers: { luma }, now: NOW });
  assert.equal(published.outcome, 'executed');
  assert.equal(calls[0].url, `${LUMA_API}/v1/events/create`);
  assert.equal((calls[0].init!.headers as Record<string, string>)['x-luma-api-key'], 'secret-luma-key');
  assert.equal(JSON.parse(String(calls[0].init!.body)).start_at, '2026-11-28T02:30:00.000Z', 'the newly confirmed date');
  assert.equal(calls[1].url, `${LUMA_API}/v1/events/get?event_id=evt-AbC123`);
  const execution = readExecution(workspaceId, second.id)!;
  assert.deepEqual([execution.externalId, execution.externalUrl, execution.simulated], ['evt-AbC123', 'https://luma.com/builders-dinner', false]);
  const timeline = readWorkspaceSnapshot(workspaceId).events.find(item => item.kind === 'executor.published');
  assert.match(timeline!.message, /live on Luma: https:\/\/luma\.com\/builders-dinner/);
  assert.equal((await executeApproval(workspaceId, second.id, { providers: { luma }, now: NOW })).outcome, 'already_executed');
  assert.equal(calls.length, 2, 'never published twice');
  assert.ok(!JSON.stringify(readWorkspaceSnapshot(workspaceId)).includes('secret-luma-key'), 'the key never reaches workspace data');
  assert.equal(lumaProviderFromEnv({ NODE_ENV: 'production' }), null);
  assert.equal(lumaProviderFromEnv({ NODE_ENV: 'test' })?.name, 'fake-luma');
});
