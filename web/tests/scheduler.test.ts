import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database, transaction } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import type { Project } from '../lib/contracts/project';
import { dispatchClaimedTask } from '../lib/server/agents/dispatcher';
import type { AnthropicModelClient, AnthropicResponse } from '../lib/server/agents/model-client';
import { dependentProjects, linkProjectEvent } from '../lib/server/discovery/changes';
import { extractEvent } from '../lib/server/discovery/extract';
import type { Resolver } from '../lib/server/discovery/fetch';
import {
  buildDiscoveryQueries, freshnessIntervalDays, nextDueAt, runDueSchedules, runDueSweeps, SWEEP_INTERVAL_DAYS,
} from '../lib/server/discovery/scheduler';
import { StubSearchProvider } from '../lib/server/discovery/search-client';
import { listClaims, readDiscoveredEvent, recordObservation } from '../lib/server/discovery/store';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import {
  claimNextTask, completeAgentTask, createGuestSession, createProject, createRun, listTriggers, readWorkspaceSnapshot, saveBrief, setProjectStatus,
} from '../lib/server/workspace/repository';

const DAY = 86_400_000;
const official = readFileSync(join(process.cwd(), 'tests', 'fixtures', 'pages', 'ai-infra-summit.html'), 'utf8');
const OFFICIAL_URL = 'https://aiinfra.example.org/2027';
/** The same official page after the organizer moves the event a week later. */
const moved = official.replace(/2027-02-10/g, '2027-02-17').replace(/2027-02-11/g, '2027-02-18').replace(/February 10/g, 'February 17').replace(/Feb(?:ruary)? 10\s*[-–]\s*11/g, 'Feb 17-18');

const brief: ResearchBrief = {
  company: 'Acme', website: 'https://acme.example', objective: 'partnerships', audience: 'Platform engineering leads',
  topics: 'AI infrastructure, MLOps', geography: 'San Francisco', from: '2026-10-01', to: '2027-03-31', budget: '15000', currency: 'USD', constraints: '',
};
const publicDns: Resolver = async () => [{ address: '93.184.216.34' }];
const at = (iso: string) => () => new Date(iso);

/** A fake web whose official page can be swapped mid-test. */
function web() {
  const site = { page: official as string | null, calls: 0 };
  const fetcher = (async () => {
    site.calls += 1;
    return site.page ? new Response(site.page, { headers: { 'content-type': 'text/html; charset=utf-8' } }) : new Response('gone', { status: 404, headers: { 'content-type': 'text/html' } });
  }) as unknown as typeof fetch;
  return { site, fetcher };
}

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'scheduler-'));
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
  return workspaceId;
}

function project(workspaceId: string, stage = 'discover', playbookId = 'sponsor-v2'): Project {
  const created = createProject(workspaceId, { playbookId, goal: 'Sponsor 3 AI infra events in SF in Q1', budget: { amount: 15000, currency: 'USD' } });
  database().prepare('UPDATE projects SET stage = ? WHERE id = ?').run(stage, created.id);
  // Project creation may queue Lead work; keep the queue empty so each test sees only what it caused.
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  return { ...created, stage };
}

/** Record the official page as first seen at the given time. */
function seedEvent(workspaceId: string, observedAt: string) {
  return transaction(() => recordObservation(workspaceId, { extraction: extractEvent(official, OFFICIAL_URL), observedAt, catalogEditionId: null, similarEventId: null })).event;
}

// --- Intervals and queries (pure) ---------------------------------------------

test('freshness checks tighten as the event approaches and stop once it is over', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  assert.equal(freshnessIntervalDays({ startsOn: '2027-02-10', endsOn: '2027-02-11' }, now), 7);
  assert.equal(freshnessIntervalDays({ startsOn: '2026-12-31', endsOn: null }, now), 3, '30 days out');
  assert.equal(freshnessIntervalDays({ startsOn: '2026-12-15', endsOn: null }, now), 3);
  assert.equal(freshnessIntervalDays({ startsOn: '2026-12-08', endsOn: null }, now), 1, '7 days out');
  assert.equal(freshnessIntervalDays({ startsOn: '2026-11-30', endsOn: '2026-12-02' }, now), 1, 'while it runs');
  assert.equal(freshnessIntervalDays({ startsOn: '2026-11-20', endsOn: '2026-11-21' }, now), null, 'over');
  assert.equal(freshnessIntervalDays({ startsOn: null, endsOn: null }, now), 7, 'unknown date');
});

test('sweep queries come from the brief audience, topics, geography and dates', () => {
  const now = new Date('2026-09-28T12:00:00Z');
  const sponsor = buildDiscoveryQueries(brief, { goal: 'Sponsor AI events', playbookId: 'sponsor-v2' }, now);
  assert.deepEqual(sponsor, [
    'AI infrastructure MLOps conference San Francisco 2026 2027 sponsorship prospectus',
    'AI infrastructure MLOps summit San Francisco 2026 2027 sponsors',
    'Platform engineering leads events San Francisco 2026 2027',
    'AI infrastructure MLOps conference San Francisco 2026 2027',
    'Platform engineering leads summit 2026 2027 call for sponsors',
    'AI infrastructure MLOps San Francisco 2026 2027 become a sponsor',
  ]);
  const host = buildDiscoveryQueries(brief, { goal: 'Host a dinner', playbookId: 'host-v2' }, now);
  assert.ok(host[0].startsWith('AI infrastructure MLOps meetup San Francisco'));
  const hostile = buildDiscoveryQueries({ ...brief, topics: '"robotics" <script>{x}</script>', audience: '', geography: '' }, { goal: 'x', playbookId: 'sponsor-v2' }, now);
  assert.ok(hostile.every(query => !/["<>{}]/.test(query) && query.length <= 120), 'quotes and markup are removed');
  assert.ok(hostile.length >= 1);
});

// --- Discovery sweeps ---------------------------------------------------------

test('a sweep queues Web Scout once per interval for active projects whose stage allows it', (t) => {
  const workspaceId = setup(t);
  const discovering = project(workspaceId);
  project(workspaceId, 'intake');
  const paused = project(workspaceId);
  setProjectStatus(workspaceId, paused.id, 'paused');
  project(workspaceId, 'discover', 'sponsor-v1');
  const created = Date.parse(discovering.createdAt);
  const day = (n: number) => new Date(created + n * DAY + 60_000);

  // A new project searches straight away instead of waiting a week for its first sweep.
  assert.equal(nextDueAt(workspaceId, day(0)), day(0).toISOString(), 'the first sweep is due at once');
  const fired = runDueSweeps(workspaceId, day(0));
  assert.equal(fired.length, 1, 'only the active v2 project in Discover');
  assert.equal(fired[0].trigger.projectId, discovering.id);
  assert.equal(fired[0].trigger.kind, 'schedule');
  assert.equal(fired[0].task?.assignedRole, 'web_scout');
  assert.equal(fired[0].task?.status, 'queued');
  assert.match(fired[0].task!.objective, /sponsorship prospectus/);
  assert.deepEqual((fired[0].trigger.payload as { queries: string[] }).queries.length, 6);

  assert.equal(runDueSweeps(workspaceId, day(0)).length, 0, 'the same tick does not fire twice');
  assert.equal(runDueSweeps(workspaceId, day(6)).length, 0, 'not due again within the interval');
  assert.equal(nextDueAt(workspaceId, day(1)), new Date(Date.parse(day(0).toISOString()) + SWEEP_INTERVAL_DAYS * DAY).toISOString());
  const second = runDueSweeps(workspaceId, day(7));
  assert.equal(second.length, 1, 'due again a week after the last sweep');
  assert.equal(second[0].duplicate, false);
  assert.equal(listTriggers(workspaceId, discovering.id).filter(item => item.kind === 'schedule').length, 2);
});

// --- Freshness ----------------------------------------------------------------

test('re-verification follows the freshness intervals with a fake clock', async (t) => {
  const workspaceId = setup(t);
  const { site, fetcher } = web();
  const event = seedEvent(workspaceId, '2026-12-01T12:00:00.000Z');
  const tick = (iso: string) => runDueSchedules(workspaceId, { now: at(iso), fetcher, resolve: publicDns });

  assert.equal((await tick('2026-12-07T12:00:00Z')).checks.length, 0, 'weekly while more than 30 days away');
  const weekly = await tick('2026-12-08T12:00:00Z');
  assert.deepEqual(weekly.checks.map(item => item.outcome), ['verified']);
  assert.equal(weekly.nextDueAt, '2026-12-15T12:00:00.000Z');
  assert.equal(readDiscoveredEvent(workspaceId, event.id).lastVerifiedAt, '2026-12-08T12:00:00.000Z');

  // Within 30 days: every 3 days.
  assert.equal((await tick('2027-01-20T12:00:00Z')).checks.length, 1);
  assert.equal((await tick('2027-01-22T12:00:00Z')).checks.length, 0);
  assert.equal((await tick('2027-01-23T12:00:00Z')).checks.length, 1);

  // Within 7 days: daily.
  assert.equal((await tick('2027-02-04T12:00:00Z')).checks.length, 1);
  assert.equal((await tick('2027-02-04T20:00:00Z')).checks.length, 0);
  assert.equal((await tick('2027-02-05T12:00:00Z')).checks.length, 1);

  // Over: no more checks and nothing scheduled.
  const calls = site.calls;
  const over = await tick('2027-02-20T12:00:00Z');
  assert.equal(over.checks.length, 0);
  assert.equal(over.nextDueAt, null);
  assert.equal(site.calls, calls);
  assert.equal(listClaims(workspaceId, 'discovered_event', event.id).filter(claim => claim.field === 'startsOn').length, 1, 'an unchanged page adds no claims');
});

test('a failed fetch is recorded and retried within a day, not on every tick', async (t) => {
  const workspaceId = setup(t);
  const { site, fetcher } = web();
  seedEvent(workspaceId, '2026-12-01T12:00:00.000Z');
  site.page = null;
  const tick = (iso: string) => runDueSchedules(workspaceId, { now: at(iso), fetcher, resolve: publicDns });
  const failed = await tick('2026-12-08T12:00:00Z');
  assert.equal(failed.checks[0].outcome, 'failed');
  assert.equal((await tick('2026-12-08T13:00:00Z')).checks.length, 0);
  site.page = official;
  assert.deepEqual((await tick('2026-12-09T12:00:00Z')).checks.map(item => item.outcome), ['verified']);
});

test('a changed date wakes the Lead on dependent projects, once, without overwriting the recorded date', async (t) => {
  const workspaceId = setup(t);
  const { site, fetcher } = web();
  const dependent = project(workspaceId);
  const unrelated = project(workspaceId);
  const paused = project(workspaceId);
  // A project is due its first sweep from the moment it is created. The ticks below are fixed dates, so the
  // projects get a fixed creation time too; with the real clock this test stopped passing on 2026-12-08.
  database().prepare('UPDATE projects SET created_at = ? WHERE workspace_id = ?').run('2026-12-01T12:00:00.000Z', workspaceId);
  const event = seedEvent(workspaceId, '2026-12-01T12:00:00.000Z');
  linkProjectEvent(workspaceId, dependent.id, event.id);
  linkProjectEvent(workspaceId, dependent.id, event.id);
  linkProjectEvent(workspaceId, paused.id, event.id);
  setProjectStatus(workspaceId, paused.id, 'paused');
  assert.deepEqual(dependentProjects(workspaceId, event.id).sort(), [dependent.id, paused.id].sort());

  site.page = moved;
  const tick = (iso: string) => runDueSchedules(workspaceId, { now: at(iso), fetcher, resolve: publicDns, maxChecks: 5 });
  const result = await tick('2026-12-08T12:00:00Z');
  assert.equal(result.checks[0].outcome, 'changed');
  assert.match(result.checks[0].detail!, /startsOn 2027-02-10 → 2027-02-17.*Not yet confirmed/);

  const woken = listTriggers(workspaceId, dependent.id).filter(item => item.kind === 'claim_changed');
  assert.deepEqual(woken.map(item => (item.payload as { field: string }).field).sort(), ['endsOn', 'startsOn']);
  assert.ok(woken.every(item => item.outcome === 'task_created'));
  const tasks = readWorkspaceSnapshot(workspaceId).tasks.filter(task => woken.some(item => item.taskId === task.id));
  assert.ok(tasks.length === 2 && tasks.every(task => task.assignedRole === 'lead' && task.status === 'queued'));
  assert.match(tasks[0].objective, /changed/);
  const start = woken.find(item => (item.payload as { field: string }).field === 'startsOn')!;
  assert.deepEqual({ ...(start.payload as Record<string, unknown>) }, {
    subject: 'AI Infra Summit 2027', subjectId: event.id, field: 'startsOn', previous: '2027-02-10', current: '2027-02-17', sourceUrl: OFFICIAL_URL, observedAt: '2026-12-08T12:00:00.000Z',
  });

  assert.deepEqual(listTriggers(workspaceId, paused.id).filter(item => item.kind === 'claim_changed').map(item => item.outcome), ['ignored', 'ignored'], 'paused projects log it without waking');
  assert.equal(listTriggers(workspaceId, unrelated.id).filter(item => item.kind === 'claim_changed').length, 0, 'projects that do not rely on the event are not woken');
  assert.equal(result.sweeps.length, 2, 'the active projects are also due a discovery sweep at this time');

  // The recorded date is kept; both values stand as conflicting claims until someone confirms.
  assert.equal(readDiscoveredEvent(workspaceId, event.id).startsOn, '2027-02-10');
  assert.deepEqual(listClaims(workspaceId, 'discovered_event', event.id).filter(claim => claim.field === 'startsOn').map(claim => [claim.value, claim.status]), [['2027-02-10', 'conflicting'], ['2027-02-17', 'conflicting']]);

  // Seeing the same moved page again does not wake anyone twice.
  const again = await tick('2026-12-15T12:00:00Z');
  assert.equal(again.checks[0].outcome, 'verified');
  assert.equal(listTriggers(workspaceId, dependent.id).filter(item => item.kind === 'claim_changed').length, 2);
});

test('Web Scout links the events it records to its project, so later changes reach that project', async (t) => {
  const workspaceId = setup(t);
  const owner = project(workspaceId);
  createRun(workspaceId, { idempotencyKey: 'scout', initialRole: 'web_scout', objective: 'Find AI infrastructure events in San Francisco.', projectId: owner.id });
  const lease = claimNextTask('worker-scout');
  assert.ok(lease && lease.assignedRole === 'web_scout');
  const toolCall = (id: string, name: string, input: unknown) => ({ type: 'tool_use' as const, id, name, input });
  const done = toolCall('done', 'completeTask', { summary: 'Recorded one event.', findings: ['Fields cite the page.'], confidence: 'medium', blockers: [], nextRecommendedAction: 'verify' });
  const queue: AnthropicResponse['content'][] = [
    [toolCall('f', 'fetchPage', { url: OFFICIAL_URL })], [toolCall('x', 'extractEvent', { url: OFFICIAL_URL })], [toolCall('s', 'upsertDiscoveredEvent', { url: OFFICIAL_URL })], [done],
  ];
  const client = { model: 'test-model', async createMessage() { return { id: 'm', type: 'message', role: 'assistant', model: 'test-model', content: queue.shift() ?? [done], stop_reason: 'tool_use' }; } } as unknown as AnthropicModelClient;
  const { fetcher } = web();
  await dispatchClaimedTask(lease, {
    repository: { completeAgentTask, failTask: () => undefined }, client, now: at('2026-12-01T12:00:00Z'),
    fetcher, resolve: publicDns, renderProvider: null, searchProvider: new StubSearchProvider([]),
  });
  const recorded = database().prepare('SELECT id FROM discovered_events WHERE workspace_id = ?').all(workspaceId) as Array<{ id: string }>;
  assert.equal(recorded.length, 1);
  assert.deepEqual(dependentProjects(workspaceId, String(recorded[0].id)), [owner.id]);
});
