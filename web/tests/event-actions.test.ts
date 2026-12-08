import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database, transaction } from '@growthx/storage';
import { dispatchClaimedTask } from '../lib/server/agents/dispatcher';
import type { AnthropicModelClient, AnthropicResponse } from '../lib/server/agents/model-client';
import { extractEvent } from '../lib/server/discovery/extract';
import { recordObservation } from '../lib/server/discovery/store';
import { listCampaigns } from '../lib/server/campaigns/store';
import { readEventResults } from '../lib/server/pipeline/event-results';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { eventKindLabel, isEventAction } from '../lib/contracts/event-actions';
import { startEventAction } from '../lib/server/pipeline/event-actions';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { claimNextTask, completeAgentTask, createGuestSession, createProject, ensureDiscoveredOpportunity, saveBrief } from '../lib/server/workspace/repository';

test('an action on one event starts the agent for that job, with fixed instructions', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'event-actions-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH; else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const workspaceId = createGuestSession().workspaceId;
  const brief: ResearchBrief = { company: 'Acme', website: 'https://acme.example', objective: 'awareness', audience: 'Founders', topics: 'AI infrastructure', geography: 'San Francisco', from: '2027-01-01', to: '2027-07-30', budget: '8000', currency: 'USD', constraints: '' };
  saveBrief(workspaceId, brief, 0);
  const project = createProject(workspaceId, { playbookId: 'sponsor-v6', goal: 'Sponsor an AI infrastructure event', budget: { amount: 8000, currency: 'USD' } });
  database().prepare(`UPDATE projects SET stage = 'discover' WHERE id = ?`).run(project.id);
  const { opportunity } = transaction(() => ensureDiscoveredOpportunity(workspaceId, { discoveredEventId: 'dev_x', title: 'LAUNCH FEST 2027', catalogEditionId: null, action: 'sponsor' }));

  const roles = (['verify', 'qualify', 'contacts', 'outreach'] as const).map(action => {
    const { run, tasks } = startEventAction(workspaceId, { action, opportunityId: opportunity.id, projectId: project.id });
    assert.equal(tasks[0].opportunityId, opportunity.id);
    assert.match(tasks[0].objective, /LAUNCH FEST 2027/);
    return { action, role: tasks[0].assignedRole, project: run.projectId ?? null };
  });
  assert.deepEqual(roles, [
    { action: 'verify', role: 'web_scout', project: project.id },
    { action: 'qualify', role: 'qualifier', project: null },
    { action: 'contacts', role: 'prospector', project: null },
    { action: 'outreach', role: 'partnerships', project: null },
  ], 'the project is attached only when its current stage (Discover) allows the agent');

  const host = transaction(() => ensureDiscoveredOpportunity(workspaceId, { discoveredEventId: 'dev_host', title: 'Our own night', catalogEditionId: null, action: 'host' }));
  assert.throws(() => startEventAction(workspaceId, { action: 'contacts', opportunityId: host.opportunity.id }), /not your own event/);
  // Invitees, invitations and promotion work for your own event and for found ones alike.
  for (const [action, role] of [['invitees', 'prospector'], ['invitations', 'partnerships'], ['promote', 'campaign']] as const) {
    for (const target of [host.opportunity.id, opportunity.id]) {
      const { tasks } = startEventAction(workspaceId, { action, opportunityId: target });
      assert.equal(tasks[0].assignedRole, role, `${action} -> ${role}`);
    }
  }
  assert.match(startEventAction(workspaceId, { action: 'invitees', opportunityId: opportunity.id }).tasks[0].objective, /Never collect individual attendees' addresses/);
  assert.throws(() => startEventAction(workspaceId, { action: 'qualify', opportunityId: 'opp_missing' }), /not found/);
  assert.equal(isEventAction('send'), false, 'only the four known actions are accepted');
});

test('a found event can be promoted, dated from its organizer\'s page', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'event-promote-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH; else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const workspaceId = createGuestSession().workspaceId;
  saveBrief(workspaceId, { company: 'Acme', website: 'https://acme.example', objective: 'awareness', audience: 'Founders', topics: 'AI', geography: 'San Francisco', from: '2027-01-01', to: '2027-07-30', budget: '8000', currency: 'USD', constraints: '' }, 0);
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  const html = '<title>fnIRL 2027 - Founders Network</title><p>May 4, 2027 · San Francisco · Venue to be announced</p>';
  const recorded = transaction(() => recordObservation(workspaceId, { extraction: extractEvent(html, 'https://foundersnetwork.com/fnirl/'), observedAt: '2026-11-28T12:00:00.000Z', catalogEditionId: null, similarEventId: null }));
  const { opportunity } = transaction(() => ensureDiscoveredOpportunity(workspaceId, { discoveredEventId: recorded.event.id, title: recorded.event.title, catalogEditionId: null, action: 'sponsor' }));
  startEventAction(workspaceId, { action: 'promote', opportunityId: opportunity.id });
  const lease = claimNextTask('worker-promote');
  assert.ok(lease && lease.assignedRole === 'campaign');
  const call = (id: string, name: string, input: unknown) => ({ type: 'tool_use' as const, id, name, input });
  const queue: AnthropicResponse['content'][] = [
    [call('ctx', 'readCampaignContext', {})],
    [call('plan', 'planCampaign', { opportunityId: opportunity.id, name: 'Meet us at fnIRL', channels: ['linkedin'] })],
    [call('done', 'completeTask', { summary: 'Planned the fnIRL promotion.', findings: [], confidence: 'medium', blockers: [], nextRecommendedAction: 'none' })],
  ];
  const results: Array<{ id: string; text: string; error: boolean }> = [];
  const client = { model: 'test-model', async createMessage(input: { messages: Array<{ role: string; content: unknown }> }) {
    const last = input.messages.at(-1);
    if (last && Array.isArray(last.content)) for (const block of last.content as Array<{ type: string; tool_use_id?: string; content?: string; is_error?: boolean }>) if (block.type === 'tool_result') results.push({ id: block.tool_use_id!, text: String(block.content), error: block.is_error === true });
    return { id: 'm', type: 'message', role: 'assistant', model: 'test-model', content: queue.shift()!, stop_reason: 'tool_use' };
  } } as unknown as AnthropicModelClient;
  await dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: () => undefined }, client, now: () => new Date('2026-11-28T12:00:00.000Z') });
  const context = JSON.parse(results.find(item => item.id === 'ctx')!.text) as { events: Array<{ opportunityId: string; hostedByClient: boolean; facts: { date: string; location: string; description: string } }> };
  const found = context.events.find(item => item.opportunityId === opportunity.id)!;
  assert.deepEqual({ hosted: found.hostedByClient, date: found.facts.date, location: found.facts.location }, { hosted: false, date: '2027-05-04', location: 'San Francisco' });
  assert.match(found.facts.description, /as announced by its organizer on foundersnetwork\.com/);
  assert.equal(results.find(item => item.id === 'plan')!.error, false);
  const [campaign] = listCampaigns(workspaceId, { opportunityId: opportunity.id });
  assert.equal(campaign.eventDate, '2027-05-04');
  assert.equal(campaign.eventLocation, 'San Francisco');
  // The event's panel shows the campaign; work started from a button reports back without a Lead review queued after it.
  const panel = readEventResults(workspaceId, opportunity.id);
  assert.deepEqual(panel.campaigns.map(item => ({ name: item.name, date: item.eventDate })), [{ name: 'Meet us at fnIRL', date: '2027-05-04' }]);
  assert.ok(panel.campaigns[0].slots.length > 0);
  assert.equal(database().prepare(`SELECT count(*) AS n FROM tasks WHERE workspace_id = ? AND assigned_role = 'lead' AND status = 'queued'`).get(workspaceId)!.n, 0);
});

test('an event is labeled by what it is, not by whether it has a draft', () => {
  assert.equal(eventKindLabel('host', false), 'Your event · no draft yet', 'an owned event without a draft is not a sponsorship');
  assert.equal(eventKindLabel('host', true), 'Event draft');
  assert.equal(eventKindLabel('sponsor', false), 'Sponsorship opportunity');
  assert.equal(eventKindLabel('sponsor', true), 'Sponsorship opportunity');
  assert.equal(eventKindLabel('attend', false), 'Event to attend');
  assert.equal(eventKindLabel('speak', false), 'Speaking opportunity');
  assert.equal(eventKindLabel('research', false), 'Event to research');
});
