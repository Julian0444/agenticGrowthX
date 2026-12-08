import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database, transaction } from '@growthx/storage';
import type { ClaimRecord } from '../lib/contracts/discovery';
import type { EventCost, ResearchBrief } from '../lib/contracts/event-gtm';
import { dispatchClaimedTask } from '../lib/server/agents/dispatcher';
import type { AgentModelClient, AnthropicMessage, AnthropicModelClient, AnthropicResponse } from '../lib/server/agents/model-client';
import { getRoleDefinition } from '../lib/server/agents/roles';
import { StubModelClient } from '../lib/server/agents/stub-model-client';
import { recordObservation } from '../lib/server/discovery/store';
import { ensurePlaybooks, PLAYBOOKS, SPONSOR_PLAYBOOK_V3 } from '../lib/server/pipeline/playbooks';
import {
  assessCost, budgetFor, dateWindowMatch, FIT_DISCLAIMER, geographyMatch, icpOverlap, rankByFit, scoreFit, sponsorTierCosts, type FitEvent,
} from '../lib/server/pipeline/scoring';
import {
  claimNextTask, completeAgentTask, createGuestSession, createOpportunity, createProject, createRun, readProjectState, readWorkspaceSnapshot, saveBrief,
} from '../lib/server/workspace/repository';

const NOW = () => new Date('2026-09-28T12:00:00.000Z');
const FLOCK = 'evt2_488feb4ea13a8d9c37e22f7a';
const SEV0 = 'evt2_70e4b620a766798264c91d9c';
const GERRIT = 'evt2_4f630a01f3ab3c5276259bfb';

const brief: ResearchBrief = {
  company: 'Acme', website: 'https://acme.example', objective: 'partnerships', audience: 'SRE and data platform engineers',
  topics: 'AI agents, AI infrastructure', geography: 'San Francisco', from: '2026-10-01', to: '2027-03-31', budget: '15000', currency: 'USD', constraints: '',
};

const event = (overrides: Partial<FitEvent> = {}): FitEvent => ({
  title: 'AI Infrastructure Summit', topics: ['ai agents', 'sre', 'data platform'], category: 'technology', city: 'San Francisco, CA', country: 'United States', modality: 'in_person',
  startDate: '2026-11-10', endDate: '2026-11-11', costs: [], ...overrides,
});
const cost = (amountMin: string, currency = 'USD', category = 'sponsorship'): EventCost => ({ id: `c-${amountMin}`, category, amountMin, amountMax: null, currency, unit: 'package', status: 'supported', source: null });
const budget = { amount: 15000, currency: 'USD' };

// --- Scoring (pure) -------------------------------------------------------------

test('each dimension is computed from data, and missing data is null rather than zero', () => {
  assert.equal(icpOverlap(brief, event()), 1);
  assert.equal(icpOverlap(brief, event({ title: 'Gardening Fair', topics: ['plants'], category: null })), 0);
  assert.equal(icpOverlap({ topics: '', audience: '' }, event()), null);

  assert.equal(geographyMatch('San Francisco', event()), 1);
  assert.equal(geographyMatch('United States', event({ city: 'Austin, TX' })), 0.6);
  assert.equal(geographyMatch('San Francisco', event({ city: 'London', country: 'United Kingdom' })), 0);
  assert.equal(geographyMatch('San Francisco', event({ city: null, country: null, modality: 'online' })), 0.5);
  assert.equal(geographyMatch('', event()), null);
  assert.equal(geographyMatch('San Francisco', event({ city: null, country: null })), null);

  assert.equal(dateWindowMatch(brief, event()), 1);
  assert.equal(dateWindowMatch(brief, event({ startDate: '2027-04-20', endDate: null })), 0.5, 'within 30 days after the window');
  assert.equal(dateWindowMatch(brief, event({ startDate: '2027-09-01', endDate: null })), 0);
  assert.equal(dateWindowMatch(brief, event({ startDate: null, endDate: null })), null);
  assert.equal(dateWindowMatch({ from: '', to: '' }, event()), null);
});

test('cost is compared with the budget only when both are known in the same currency', () => {
  assert.equal(assessCost([cost('10000')], budget).status, 'within_budget');
  assert.equal(assessCost([cost('25000')], budget).status, 'over_budget');
  assert.equal(assessCost([cost('2000', 'USD', 'ticket'), cost('25000')], budget).amount, 25000, 'a sponsorship line is preferred over a ticket');
  assert.equal(assessCost([], budget).status, 'unknown');
  assert.equal(assessCost([cost('10000', 'EUR')], budget).status, 'unknown', 'no currency conversion');
  assert.equal(assessCost([cost('10000')], { amount: null, currency: 'USD' }).status, 'unknown');
  assert.deepEqual(budgetFor(null, brief), { amount: 15000, currency: 'USD' });
  assert.deepEqual(budgetFor({ amount: 8000, currency: 'EUR' }, brief), { amount: 8000, currency: 'EUR' }, 'the project budget wins');
});

test('a known cost over budget lowers the score; an unknown cost stays unknown and is not guessed', () => {
  const unknown = scoreFit({ event: event(), brief, budget });
  const within = scoreFit({ event: event({ costs: [cost('9000')] }), brief, budget });
  const over = scoreFit({ event: event({ costs: [cost('25000')] }), brief, budget });
  assert.equal(unknown.dimensions.cost, null);
  assert.equal(unknown.cost.status, 'unknown');
  assert.ok(unknown.coverage < 1);
  assert.ok(unknown.notes.some(note => /stays unknown/.test(note)));
  assert.equal(within.score, 100);
  assert.equal(over.dimensions.cost, 0);
  assert.ok(over.score < unknown.score && over.score <= 55, 'over budget cannot stay above the shortlist bar');
  assert.deepEqual(scoreFit({ event: event(), brief, budget }), unknown, 'deterministic');
  assert.match(FIT_DISCLAIMER, /not ROI/);
  const ranked = rankByFit([{ title: 'Over', fit: over }, { title: 'Unknown', fit: unknown }, { title: 'Within', fit: within }]);
  assert.deepEqual(ranked.map(item => item.title), ['Within', 'Unknown', 'Over']);
  for (const fit of [unknown, within, over]) assert.ok(Number.isInteger(fit.score) && fit.score >= 0 && fit.score <= 100);
});

test('sponsor tiers found on event pages become sourced cost lines; conflicting ones are left out', () => {
  const claim = (value: string, status: ClaimRecord['status']): ClaimRecord => ({ id: `claim-${value}`, subjectType: 'discovered_event', subjectId: 'disc', field: 'sponsorTier', value, status, sourceUrl: 'https://flock.example/sponsor', observedAt: '2026-09-01T00:00:00.000Z', createdAt: '2026-09-01T00:00:00.000Z' });
  const costs = sponsorTierCosts([claim('Gold: USD 25,000', 'pending'), claim('Silver: USD 12,500', 'conflicting'), claim('Mystery tier', 'pending')]);
  assert.equal(costs.length, 1);
  assert.equal(costs[0].amountMin, '25000');
  assert.equal(costs[0].currency, 'USD');
  assert.equal(costs[0].source?.url, 'https://flock.example/sponsor');
});

test('Qualifier has scoring tools, and version 3 playbooks allow it in Qualify only', () => {
  const tools = getRoleDefinition('qualifier').tools.map(tool => tool.name);
  for (const name of ['getEventEvidence', 'readSponsorHistory', 'compareOpportunities', 'scoreFit', 'saveQualification', 'completeTask']) assert.ok(tools.includes(name), name);
  assert.ok(!tools.includes('proposePlan'), 'Qualifier cannot set fit by hand');
  assert.equal(PLAYBOOKS.sponsor.stages.find(stage => stage.id === 'qualify')?.allowedRoles.includes('qualifier'), true);
  assert.deepEqual(SPONSOR_PLAYBOOK_V3.stages.filter(stage => stage.allowedRoles.includes('qualifier')).map(stage => stage.id), ['qualify']);
});

// --- Agent ----------------------------------------------------------------------

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'qualifier-'));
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
  const project = createProject(workspaceId, { playbookId: 'sponsor-v3', goal: 'Sponsor AI infra events in SF', budget });
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  const opportunities = Object.fromEntries([[FLOCK, 'FLOCK'], [SEV0, 'SEV0'], [GERRIT, 'Gerrit User Summit']].map(([catalogEventId, title]) => [catalogEventId,
    createOpportunity(workspaceId, { catalogEventId, title, action: 'research', rationale: 'Catalog candidate.', evidenceIds: [`catalog:${catalogEventId}`] })]));
  return { workspaceId, project, opportunities };
}

const toolCall = (id: string, name: string, input: unknown) => ({ type: 'tool_use' as const, id, name, input });
function scripted(rounds: AnthropicResponse['content'][], requests: Array<{ messages: AnthropicMessage[] }>) {
  const done = toolCall('done', 'completeTask', { summary: 'Ranked the opportunities by computed fit.', findings: ['Fit is relative.'], confidence: 'medium', blockers: [], nextRecommendedAction: 'verify' });
  const queue = [...rounds, [done]];
  return { model: 'test-model', async createMessage(input: { messages: AnthropicMessage[] }) { requests.push(input); return { id: 'm', type: 'message', role: 'assistant', model: 'test-model', content: queue.shift() ?? [done], stop_reason: 'tool_use' }; } } as unknown as AnthropicModelClient;
}

async function run(workspaceId: string, projectId: string, role: 'lead' | 'qualifier', key: string, client: AgentModelClient) {
  createRun(workspaceId, { idempotencyKey: key, initialRole: role, objective: role === 'lead' ? 'Review the project stage and decide the next work.' : 'Rank the saved opportunities for this project.', projectId });
  const lease = claimNextTask(`worker-${key}`);
  assert.ok(lease && lease.assignedRole === role, `${role} task claimed`);
  await dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: () => undefined }, client, now: NOW });
  return lease;
}

function results(requests: Array<{ messages: AnthropicMessage[] }>) {
  const blocks = requests.flatMap(request => request.messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []))
    .filter(block => block.type === 'tool_result') as unknown as Array<{ tool_use_id: string; is_error?: boolean; content: string }>;
  return new Map(blocks.map(block => [block.tool_use_id, block]));
}

test('Qualifier ranks with computed fit: a known cost over budget lowers the rank and an unknown cost stays unknown', async (t) => {
  const { workspaceId, project, opportunities } = setup(t);
  database().prepare('UPDATE projects SET stage = ? WHERE id = ?').run('qualify', project.id);

  const before: Array<{ messages: AnthropicMessage[] }> = [];
  await run(workspaceId, project.id, 'qualifier', 'q1', scripted([[toolCall('c1', 'compareOpportunities', {})]], before));
  const first = JSON.parse(results(before).get('c1')!.content) as { ranked: Array<{ opportunityId: string; fit: { score: number; cost: { status: string } } }> };
  assert.equal(first.ranked[0].opportunityId, opportunities[FLOCK].id, 'FLOCK fits best while its cost is unknown');
  assert.ok(first.ranked.every(item => item.fit.cost.status === 'unknown'), 'the catalog publishes no prices');

  // Web Scout read FLOCK's sponsorship page: the cheapest tier is over the 15,000 USD budget.
  const html = `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Event","name":"FLOCK 2026","startDate":"2026-10-14","location":{"@type":"Place","address":{"addressLocality":"San Francisco","addressCountry":"US"}}}</script></head><body><h2>Sponsorship</h2><p>Gold sponsor: $25,000</p><p>Platinum sponsor: $40,000</p></body></html>`;
  const { extractEvent } = await import('../lib/server/discovery/extract');
  transaction(() => recordObservation(workspaceId, { extraction: extractEvent(html, 'https://www.goflock.ai/2026/sponsor'), observedAt: NOW().toISOString(), catalogEditionId: FLOCK, similarEventId: null }));

  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  const after: Array<{ messages: AnthropicMessage[] }> = [];
  await run(workspaceId, project.id, 'qualifier', 'q2', scripted([
    [toolCall('c2', 'compareOpportunities', {})],
    [toolCall('s1', 'saveQualification', { opportunityId: opportunities[FLOCK].id, action: 'sponsor', state: 'planned', rationale: 'Strong audience and location match for this brief.' })],
    [toolCall('s2', 'saveQualification', { opportunityId: opportunities[FLOCK].id, action: 'attend', state: 'needs_review', rationale: 'Good audience match, but the cheapest sponsorship tier is over budget, so attend instead.' })],
    [toolCall('s3', 'saveQualification', { opportunityId: opportunities[SEV0].id, action: 'sponsor', state: 'planned', rationale: 'This will generate strong ROI for the team.' })],
    [toolCall('s4', 'saveQualification', { opportunityId: opportunities[SEV0].id, action: 'sponsor', state: 'planned', rationale: 'Local, in the window, overlapping data audience; sponsorship cost is unknown and must be asked. Fit is relative, not ROI, and there is no guarantee of leads.' })],
  ], after));
  const out = results(after);
  const second = JSON.parse(out.get('c2')!.content) as { ranked: Array<{ opportunityId: string; fit: { score: number; dimensions: { cost: number | null }; cost: { status: string; amount: number | null } } }> };
  const flock = second.ranked.find(item => item.opportunityId === opportunities[FLOCK].id)!;
  const sev0 = second.ranked.find(item => item.opportunityId === opportunities[SEV0].id)!;
  assert.equal(flock.fit.cost.status, 'over_budget');
  assert.equal(flock.fit.cost.amount, 25000);
  assert.ok(flock.fit.score < first.ranked[0].fit.score && flock.fit.score <= 55);
  assert.equal(second.ranked[0].opportunityId, opportunities[SEV0].id, 'the over-budget event drops below an event with unknown cost');
  assert.equal(sev0.fit.cost.status, 'unknown');
  assert.equal(sev0.fit.dimensions.cost, null, 'unknown cost is not counted as zero or guessed');

  assert.equal(out.get('s1')!.is_error, true, 'cannot plan an event whose computed fit is under 60');
  assert.notEqual(out.get('s2')!.is_error, true);
  assert.match(out.get('s3')!.content, /not ROI/);
  assert.notEqual(out.get('s4')!.is_error, true, 'saying what fit is not (not ROI, no guarantee) is allowed');

  const saved = readWorkspaceSnapshot(workspaceId).opportunities;
  const savedFlock = saved.find(item => item.id === opportunities[FLOCK].id)!;
  const savedSev0 = saved.find(item => item.id === opportunities[SEV0].id)!;
  assert.deepEqual([savedFlock.action, savedFlock.state, savedFlock.fit], ['attend', 'needs_review', flock.fit.score]);
  assert.deepEqual([savedSev0.action, savedSev0.state, savedSev0.fit], ['sponsor', 'planned', sev0.fit.score], 'the saved fit is the computed score');
  assert.ok(readWorkspaceSnapshot(workspaceId).tasks.some(task => task.assignedRole === 'lead' && task.status === 'queued'), 'Lead reviews the ranking next');
});

test('Discover → Qualify → Engage exit criteria work end to end with the stub model', async (t) => {
  const { workspaceId, project } = setup(t);
  database().prepare('UPDATE projects SET stage = ? WHERE id = ?').run('discover', project.id);
  const stub = new StubModelClient();

  await run(workspaceId, project.id, 'lead', 'lead-discover', stub);
  assert.equal(readProjectState(workspaceId, project.id).project.stage, 'qualify', 'three candidates meet Discover');

  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  await run(workspaceId, project.id, 'lead', 'lead-qualify-early', stub);
  assert.equal(readProjectState(workspaceId, project.id).project.stage, 'qualify', 'no shortlist yet, so Lead cannot move on');

  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  await run(workspaceId, project.id, 'qualifier', 'qualify', stub);
  const planned = readWorkspaceSnapshot(workspaceId).opportunities.filter(item => item.state === 'planned');
  assert.ok(planned.length >= 1 && planned.every(item => (item.fit ?? 0) >= 60));
  assert.ok(readWorkspaceSnapshot(workspaceId).opportunities.every(item => item.state !== 'planned' || /Stub model/.test(item.rationale)), 'stub reasons say they came from the stub');

  const followUp = claimNextTask('worker-follow-up');
  assert.ok(followUp && followUp.assignedRole === 'lead');
  await dispatchClaimedTask(followUp, { repository: { completeAgentTask, failTask: () => undefined }, client: stub, now: NOW });
  const state = readProjectState(workspaceId, project.id);
  assert.equal(state.project.stage, 'engage');
});

test('a title-only event is unknown on audience unless its title matches, and partial words count', () => {
  const brief = { topics: 'ship AI services to production', audience: 'Platform engineering leads' };
  const bare = (title: string) => ({ title, topics: [], category: null });
  assert.equal(icpOverlap(brief, bare('Interrupt 27')), null);
  assert.equal(icpOverlap(brief, bare('PlatformCon Live Day')), 0.75);
  assert.equal(icpOverlap(brief, bare('AI Platform Summit')), 1);
  // With topics, a miss is still a real mismatch.
  assert.equal(icpOverlap(brief, { title: 'Gardening Fair', topics: ['plants'], category: null }), 0);
});

test('nearby Bay Area cities count when the brief allows them', () => {
  const at = (city: string) => ({ city, country: 'United States', modality: null });
  assert.equal(geographyMatch('San Francisco and nearby cities', at('Santa Clara')), 0.8);
  assert.equal(geographyMatch('San Francisco and nearby cities', at('San Francisco')), 1);
  assert.equal(geographyMatch('San Francisco', at('Santa Clara')), 0);
  assert.equal(geographyMatch('San Francisco and nearby cities', at('Austin')), 0);
});
