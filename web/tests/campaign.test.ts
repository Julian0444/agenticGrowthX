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
import { decideApproval, listApprovals } from '../lib/server/approvals/store';
import { buildCalendar, confirmedFacts, copyProblems, datesInText, type ConfirmedFacts } from '../lib/server/campaigns/facts';
import { listCampaigns } from '../lib/server/campaigns/store';
import { providersFor } from '../lib/server/executor/api';
import { executeDueApprovals } from '../lib/server/executor/executor';
import { advanceProjectStage, ensurePlaybooks, PLAYBOOKS, projectStageProgress } from '../lib/server/pipeline/playbooks';
import {
  claimNextTask, completeAgentTask, createDraft, createGuestSession, createOpportunity, createProject, createRun, readWorkspaceSnapshot, saveBrief, updateDraft,
} from '../lib/server/workspace/repository';

const NOW = () => new Date('2026-10-01T12:00:00.000Z');

const facts = (overrides: Partial<ConfirmedFacts> = {}): ConfirmedFacts => ({
  opportunityId: 'opp', draftVersion: 2, title: 'Builders Dinner', date: '2026-11-20', location: 'Pier 27', startTime: null, timezone: null, description: '', coverImageUrl: null,
  unconfirmed: { dates: [], venues: ['The Battery'] }, ...overrides,
});

// --- Calendar and copy checks (pure) ----------------------------------------------

test('the calendar is dated from the confirmed event date, per channel, skipping past slots', () => {
  const { slots, skipped } = buildCalendar('2026-11-20', ['email', 'linkedin', 'x'], NOW());
  assert.deepEqual(slots.map(slot => [slot.key, slot.scheduledFor.slice(0, 10)]), [
    ['email:announce', '2026-10-23'], ['linkedin:announce', '2026-10-23'], ['x:announce', '2026-10-23'],
    ['email:reminder', '2026-11-06'], ['linkedin:reminder', '2026-11-06'],
    ['email:last_call', '2026-11-17'], ['x:last_call', '2026-11-17'],
    ['linkedin:day_of', '2026-11-20'], ['x:day_of', '2026-11-20'],
    ['email:thank_you', '2026-11-21'], ['linkedin:thank_you', '2026-11-21'],
  ]);
  assert.deepEqual(skipped, []);
  assert.ok(slots.every(slot => slot.scheduledFor.endsWith('T16:00:00.000Z')));
  const soon = buildCalendar('2026-10-10', ['email'], NOW());
  assert.deepEqual(soon.skipped, ['email:announce', 'email:reminder'], 'slots that would be in the past are left out');
  assert.deepEqual(soon.slots.map(slot => slot.key), ['email:last_call', 'email:thank_you']);
  assert.throws(() => buildCalendar('TBD', ['email'], NOW()), /confirmed event date/);
});

test('copy may only state the confirmed date and venue', () => {
  assert.deepEqual(datesInText('Join us Nov 20, 2026 (11/20) — doors 6pm. See you 20th November!').map(item => [item.month, item.day, item.year]), [[11, 20, 2026], [11, 20, null], [11, 20, null]]);
  assert.deepEqual(copyProblems('Join us on November 20 at Pier 27. RSVP by 2026-11-20.', facts()), []);
  assert.match(copyProblems('Save the date: Nov 22.', facts())[0], /"Nov 22" is not the confirmed event date \(2026-11-20\)/);
  assert.match(copyProblems('Join us Nov 20, 2027.', facts())[0], /not the confirmed event date/, 'the year must match too');
  assert.match(copyProblems('Dinner at The Battery.', facts())[0], /"The Battery" is a proposed venue/);
  assert.match(copyProblems('Join us Nov 20.', facts({ date: null }))[0], /no date is confirmed yet/);
});

// --- Confirmed facts from drafts --------------------------------------------------

const brief: ResearchBrief = {
  company: 'Acme', website: 'https://acme.example', objective: 'awareness', audience: 'AI engineers', topics: 'AI agents', geography: 'San Francisco',
  from: '2026-10-01', to: '2027-03-31', budget: '8000', currency: 'USD', constraints: '',
};

const draft = (overrides: Partial<EventDraftFields> = {}): EventDraftFields => ({
  title: 'Builders Dinner', description: 'An evening for people shipping AI agents.', audience: 'AI engineers', format: 'Dinner', agenda: 'Talks, then dinner', host: 'Acme',
  cta: 'Request an invite', date: '2026-11-20', timezone: 'America/Los_Angeles', location: 'Pier 27', productionBrief: 'Seated dinner for 40', sourceRefs: [],
  coverImageUrl: '/api/covers/abc123', proposedDetails: { date: '2026-11-20', time: '18:30', venue: 'The Battery', capacity: '40' }, ...overrides,
});

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'campaign-'));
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
  const project = createProject(workspaceId, { playbookId: 'host-v5', goal: 'Host a 40-person builders dinner in SF in November', budget: { amount: 8000, currency: 'USD' } });
  database().prepare(`UPDATE projects SET stage = 'promote' WHERE id = ?`).run(project.id);
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  const opportunity = createOpportunity(workspaceId, { title: 'Builders Dinner', action: 'host', state: 'planned', rationale: 'Owned event for the brief.', evidenceIds: ['brief:1'] });
  return { workspaceId, project, opportunity };
}

test('only values the user saved count as confirmed', (t) => {
  const { workspaceId, opportunity } = setup(t);
  const proposed = createDraft(workspaceId, opportunity.id, draft(), 'producer');
  const before = confirmedFacts(workspaceId, opportunity.id)!;
  assert.equal(before.date, null, 'a date the Producer wrote is a proposal');
  assert.equal(before.location, null);
  assert.deepEqual(before.unconfirmed.dates, ['2026-11-20']);
  assert.ok(before.unconfirmed.venues.includes('Pier 27') && before.unconfirmed.venues.includes('The Battery'));
  updateDraft(workspaceId, proposed.id, 1, draft(), 'user');
  const after = confirmedFacts(workspaceId, opportunity.id)!;
  assert.equal(after.date, '2026-11-20');
  assert.equal(after.location, 'Pier 27');
  assert.deepEqual(after.unconfirmed.venues, ['The Battery'], 'the proposed venue stays unconfirmed');
  updateDraft(workspaceId, proposed.id, 2, draft({ date: '2026-11-27' }), 'producer');
  assert.equal(confirmedFacts(workspaceId, opportunity.id)!.date, null, 'a later agent change un-confirms the date');
});

// --- Agent ------------------------------------------------------------------------

const toolCall = (id: string, name: string, input: unknown) => ({ type: 'tool_use' as const, id, name, input });

async function runCampaign(workspaceId: string, projectId: string, key: string, rounds: AnthropicResponse['content'][], blockers: string[] = []) {
  createRun(workspaceId, { idempotencyKey: key, initialRole: 'campaign', objective: 'Plan and draft the campaign for the Builders Dinner.', projectId });
  const lease = claimNextTask(`worker-${key}`);
  assert.ok(lease && lease.assignedRole === 'campaign');
  const done = toolCall('done', 'completeTask', { summary: 'Campaign drafted for approval.', findings: ['Only confirmed facts are used.'], confidence: 'medium', blockers, nextRecommendedAction: 'wait' });
  const queue = [...rounds, [done]];
  const requests: Array<{ messages: AnthropicMessage[] }> = [];
  const client = { model: 'test-model', async createMessage(input: { messages: AnthropicMessage[] }) { requests.push(input); return { id: 'm', type: 'message', role: 'assistant', model: 'test-model', content: queue.shift() ?? [done], stop_reason: 'tool_use' }; } } as unknown as AnthropicModelClient;
  await dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: () => undefined }, client, now: NOW });
  return new Map((requests.flatMap(request => request.messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []))
    .filter(block => block.type === 'tool_result') as unknown as Array<{ tool_use_id: string; is_error?: boolean; content: string }>).map(block => [block.tool_use_id, block]));
}

test('Campaign Launcher has its tools, and version 5 playbooks allow it in Promote', () => {
  const tools = getRoleDefinition('campaign').tools.map(item => item.name);
  for (const name of ['readCampaignContext', 'planCampaign', 'draftAsset', 'generateCreative', 'scheduleAsset', 'requestApproval']) assert.ok(tools.includes(name), name);
  assert.ok(!tools.some(name => /send|publish|post/i.test(name)));
  assert.deepEqual(PLAYBOOKS.host.stages.filter(stage => stage.allowedRoles.includes('campaign')).map(stage => stage.id), ['promote']);
});

test('a host project campaign gets a dated calendar, and copy with an unconfirmed date or venue is rejected', async (t) => {
  const { workspaceId, project, opportunity } = setup(t);
  const proposed = createDraft(workspaceId, opportunity.id, draft(), 'producer');
  const early = await runCampaign(workspaceId, project.id, 'early', [[toolCall('plan', 'planCampaign', { opportunityId: opportunity.id, name: 'Builders Dinner launch', channels: ['email', 'linkedin'] })]], ['The event date is not confirmed.']);
  assert.match(early.get('plan')!.content, /event date is not confirmed \(2026-11-20 is only proposed\)/);
  assert.equal(listCampaigns(workspaceId).length, 0);

  updateDraft(workspaceId, proposed.id, 1, draft(), 'user');
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  const run = await runCampaign(workspaceId, project.id, 'confirmed', [
    [toolCall('ctx', 'readCampaignContext', {})],
    [toolCall('plan', 'planCampaign', { opportunityId: opportunity.id, name: 'Builders Dinner launch', channels: ['email', 'linkedin', 'x'] })],
    [toolCall('ok', 'draftAsset', { slot: 'linkedin:announce', title: 'Builders Dinner · Nov 20', subject: null, body: 'We are hosting 40 people shipping AI agents for dinner on November 20 at Pier 27. Talks, then dinner. Details: https://acme.example/dinner.', cta: 'Request an invite' })],
    [toolCall('wrong-date', 'draftAsset', { slot: 'email:reminder', title: 'Two weeks to go', subject: 'Builders Dinner is Nov 22', body: 'Doors open Nov 22 for the Builders Dinner. Request an invite today.', cta: 'Request an invite' })],
    [toolCall('wrong-venue', 'draftAsset', { slot: 'x:announce', title: 'Builders Dinner', subject: null, body: 'Builders Dinner at The Battery on Nov 20. Come build with us.', cta: 'Request an invite' })],
    [toolCall('fixed', 'draftAsset', { slot: 'email:reminder', title: 'Two weeks to go', subject: 'Builders Dinner · two weeks to go', body: 'Two weeks until the Builders Dinner on Nov 20 at Pier 27. A few seats remain for people shipping agents.', cta: 'Request an invite' })],
    [toolCall('cover', 'generateCreative', { slot: 'linkedin:announce' })],
    [toolCall('late', 'scheduleAsset', { slot: 'email:reminder', scheduledFor: '2026-12-30T16:00:00Z' })],
    [toolCall('approve', 'requestApproval', { slot: 'linkedin:announce' })],
    [toolCall('approve-2', 'requestApproval', { slot: 'email:reminder' })],
  ]);
  const context = JSON.parse(run.get('ctx')!.content) as { events: Array<{ facts: ConfirmedFacts }> };
  assert.equal(context.events[0].facts.date, '2026-11-20');
  const plan = JSON.parse(run.get('plan')!.content) as { calendar: Array<{ key: string; scheduledFor: string }> };
  assert.equal(plan.calendar.length, 11);
  assert.notEqual(run.get('ok')!.is_error, true);
  assert.match(run.get('wrong-date')!.content, /"Nov 22" is not the confirmed event date/);
  assert.match(run.get('wrong-venue')!.content, /"The Battery" is a proposed venue/);
  assert.notEqual(run.get('fixed')!.is_error, true);
  assert.match(run.get('late')!.content, /no later than two days after the event/);

  const [campaign] = listCampaigns(workspaceId, { projectId: project.id });
  assert.equal(campaign.eventDate, '2026-11-20');
  assert.equal(campaign.calendar.length, 11, 'the dated calendar is saved');
  assert.deepEqual(campaign.assets.map(asset => [asset.slotKey, asset.status, asset.scheduledFor?.slice(0, 10)]), [
    ['linkedin:announce', 'pending_approval', '2026-10-23'], ['email:reminder', 'pending_approval', '2026-11-06'],
  ]);
  assert.equal(campaign.assets[0].creativeUrl, '/api/covers/abc123', 'the event cover is reused');
  assert.match(campaign.assets[0].content.body, /https:\/\/acme\.example\/dinner\?utm_source=linkedin&utm_medium=social&utm_campaign=builders-dinner-launch-[0-9a-f]{6}&utm_content=announce\./, 'links carry UTM tags');
  const announceApproval = listApprovals(workspaceId, { projectId: project.id }).find(item => item.summary.startsWith('Announcement'))!;
  assert.equal(announceApproval.payload.body, campaign.assets[0].content.body, 'the approved copy is the tagged copy');
  const approvals = listApprovals(workspaceId, { projectId: project.id });
  assert.equal(approvals.length, 2);
  assert.ok(approvals.every(item => item.kind === 'post_social' && item.status === 'pending' && /copy-ready, you post it/.test(item.account)));
  assert.ok(approvals.some(item => item.scheduledFor === '2026-10-23T16:00:00.000Z'));
  const events = readWorkspaceSnapshot(workspaceId).events.filter(item => item.kind.startsWith('campaign.'));
  assert.deepEqual(events.map(item => item.kind), ['campaign.planned', 'campaign.assets_drafted']);
  assert.ok(events.every(item => /Nothing is posted/.test(item.message)));
});

test('Promote is done once an approved campaign action has run, and a simulated run counts', async (t) => {
  const { workspaceId, project, opportunity } = setup(t);
  const proposed = createDraft(workspaceId, opportunity.id, draft(), 'producer');
  updateDraft(workspaceId, proposed.id, 1, draft(), 'user');
  const launched = () => projectStageProgress(workspaceId, project.id).criteria.find(item => item.id === 'campaign_launched')!;
  assert.match(launched().detail, /Have Campaign prepare the campaign/);

  await runCampaign(workspaceId, project.id, 'launch', [
    [toolCall('plan', 'planCampaign', { opportunityId: opportunity.id, name: 'Builders Dinner launch', channels: ['linkedin'] })],
    [toolCall('copy', 'draftAsset', { slot: 'linkedin:announce', title: 'Builders Dinner · Nov 20', subject: null, body: 'We are hosting 40 people shipping AI agents for dinner on November 20 at Pier 27.', cta: 'Request an invite' })],
    [toolCall('approve', 'requestApproval', { slot: 'linkedin:announce' })],
  ]);
  const [approval] = listApprovals(workspaceId, { projectId: project.id });
  assert.equal(launched().met, false, 'asking for approval launches nothing');
  assert.match(launched().detail, /1 campaign action waiting for your approval/);
  assert.throws(() => advanceProjectStage(workspaceId, project.id, { toStage: 'learn' }));

  decideApproval(workspaceId, approval.id, { decision: 'approved', decidedBy: 'guest:user_1' }, NOW());
  assert.equal(launched().met, false, 'an approved post waits for its calendar date');
  assert.match(launched().detail, /1 approved campaign action scheduled/);

  // Course mode providers: the post becomes a copy-ready reminder and nothing is published.
  const [ran] = await executeDueApprovals(workspaceId, { providers: providersFor(workspaceId, {}), now: () => new Date('2026-10-23T16:00:01.000Z') });
  assert.equal(ran.result.outcome, 'executed');
  assert.equal(launched().met, true);
  assert.match(launched().detail, /1 approved campaign action ran/);
  assert.equal(advanceProjectStage(workspaceId, project.id, { toStage: 'learn' }).project.stage, 'learn');
});
