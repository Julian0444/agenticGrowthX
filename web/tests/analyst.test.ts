import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { dispatchClaimedTask } from '../lib/server/agents/dispatcher';
import type { AnthropicMessage, AnthropicModelClient, AnthropicResponse } from '../lib/server/agents/model-client';
import { getRoleDefinition } from '../lib/server/agents/roles';
import { recordMetrics } from '../lib/server/analytics/metrics';
import { citedPreferences, insertPreference, latestReport, listPreferences, PreferenceReviewError, reportMetrics, reviewPreference } from '../lib/server/analytics/reports';
import { listProjectSummaries, readProjectReport } from '../lib/server/pipeline/project-api';
import { ensurePlaybooks, PLAYBOOKS } from '../lib/server/pipeline/playbooks';
import { claimNextTask, completeAgentTask, createGuestSession, createProject, createRun, readWorkspaceSnapshot, saveBrief } from '../lib/server/workspace/repository';

const NOW = () => new Date('2026-12-01T12:00:00.000Z');
const brief: ResearchBrief = {
  company: 'Acme', website: 'https://acme.example', objective: 'awareness', audience: 'AI engineers', topics: 'AI agents', geography: 'San Francisco',
  from: '2027-01-01', to: '2027-06-30', budget: '8000', currency: 'USD', constraints: '',
};

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'analyst-'));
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

function project(workspaceId: string, stage: string, goal: string) {
  const created = createProject(workspaceId, { playbookId: 'host-v6', goal, budget: { amount: 8000, currency: 'USD' } });
  database().prepare('UPDATE projects SET stage = ? WHERE id = ?').run(stage, created.id);
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  return created;
}

const toolCall = (id: string, name: string, input: unknown) => ({ type: 'tool_use' as const, id, name, input });

async function run(workspaceId: string, projectId: string, role: 'analyst' | 'lead', key: string, rounds: AnthropicResponse['content'][]) {
  createRun(workspaceId, { idempotencyKey: key, initialRole: role, objective: role === 'analyst' ? 'Write the post-event report for the builders dinner.' : 'Plan the next event for this project.', projectId });
  const lease = claimNextTask(`worker-${key}`);
  assert.ok(lease && lease.assignedRole === role);
  const done = toolCall('done', 'completeTask', { summary: role === 'analyst' ? 'Report written.' : 'Proposed the next concept.', findings: [], confidence: 'medium', blockers: [], nextRecommendedAction: 'none' });
  const queue = [...rounds, [done]];
  const requests: Array<{ messages: AnthropicMessage[] }> = [];
  const client = { model: 'test-model', async createMessage(input: { messages: AnthropicMessage[] }) { requests.push(input); return { id: 'm', type: 'message', role: 'assistant', model: 'test-model', content: queue.shift() ?? [done], stop_reason: 'tool_use' }; } } as unknown as AnthropicModelClient;
  await dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: () => undefined }, client, now: NOW });
  const results = new Map((requests.flatMap(request => request.messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []))
    .filter(block => block.type === 'tool_result') as unknown as Array<{ tool_use_id: string; is_error?: boolean; content: string }>).map(block => [block.tool_use_id, block]));
  return { results, context: String(requests[0].messages[0].content) };
}

const metric = (kind: 'registration' | 'attendance' | 'cost', ref: string, value = 1, unit: string | null = null) => ({ metric: kind, value, unit, source: kind === 'cost' ? 'approval' as const : 'luma' as const, sourceRef: ref, occurredAt: '2026-11-20T02:00:00.000Z' });

test('ratios appear only when both numbers are known', (t) => {
  const workspaceId = setup(t);
  const dinner = project(workspaceId, 'learn', 'Host a builders dinner');
  const empty = reportMetrics(workspaceId, dinner.id);
  assert.equal(empty.costPerRegistration, null);
  assert.ok(empty.notes.includes('Cost per registration is unknown: no spend is recorded.'));
  recordMetrics(workspaceId, { projectId: dinner.id }, [metric('registration', 'a'), metric('registration', 'b'), metric('registration', 'c'), metric('attendance', 'a')]);
  assert.equal(reportMetrics(workspaceId, dinner.id).costPerRegistration, null, 'registrations without spend still have no cost ratio');
  recordMetrics(workspaceId, { projectId: dinner.id }, [metric('cost', 'venue', 1800, 'USD')]);
  const known = reportMetrics(workspaceId, dinner.id);
  assert.deepEqual(known.costPerRegistration, { value: 600, currency: 'USD' });
  assert.equal(known.costPerMeeting, null);
  assert.ok(known.notes.includes('Cost per meeting is unknown: no meetings are recorded for this project.'));
  recordMetrics(workspaceId, { projectId: dinner.id }, [metric('cost', 'catering', 500, 'EUR')]);
  assert.equal(reportMetrics(workspaceId, dinner.id).costPerRegistration, null, 'mixed currencies are not converted');
});

test('Analyst writes a report from computed numbers and records preferences; the next project’s Lead receives and cites them', async (t) => {
  assert.ok(getRoleDefinition('analyst').tools.every(item => !/send|publish|post/i.test(item.name)));
  assert.deepEqual(PLAYBOOKS.host.stages.filter(stage => stage.allowedRoles.includes('analyst')).map(stage => stage.id), ['learn']);
  const workspaceId = setup(t);
  const dinner = project(workspaceId, 'learn', 'Host a builders dinner');
  recordMetrics(workspaceId, { projectId: dinner.id }, [metric('registration', 'a'), metric('registration', 'b'), metric('registration', 'c'), metric('attendance', 'a'), metric('cost', 'venue', 1800, 'USD')]);

  const analyst = await run(workspaceId, dinner.id, 'analyst', 'report', [
    [toolCall('metrics', 'readMetrics', {})],
    [toolCall('wrong', 'writeReport', { summary: 'The dinner drew three registrations at $500 per registration, a strong result for the team.', highlights: [], lessons: [] })],
    [toolCall('roi', 'writeReport', { summary: 'The dinner delivered a great ROI for Acme and will generate pipeline next quarter.', highlights: [], lessons: [] })],
    [toolCall('meeting', 'writeReport', { summary: 'Three people registered; the cost was $900 per meeting booked afterwards.', highlights: [], lessons: [] })],
    [toolCall('report', 'writeReport', {
      summary: 'Three people registered and one checked in. Recorded spend was $1,800, so the cost was $600 per registration. Meetings are not recorded yet.',
      highlights: ['The hands-on format drew the most engaged guests.'], lessons: ['Booth-style formats were not tried; the workshop format worked.', 'Keep events under $10k.'],
    })],
    [toolCall('prefs', 'updatePreferences', { add: [
      { statement: 'Prefers workshops over booths', evidence: 'The hands-on dinner drew engaged guests at $600 per registration.' },
      { statement: 'Avoid events over $10k', evidence: 'The whole dinner cost $1,800 against an $8,000 budget.' },
    ], retire: [] })],
  ]);
  const read = JSON.parse(analyst.results.get('metrics')!.content) as { costPerRegistration: { value: number } };
  assert.equal(read.costPerRegistration.value, 600);
  assert.match(analyst.results.get('wrong')!.content, /"\$500 per registration" does not match the computed 600 USD/);
  assert.match(analyst.results.get('roi')!.content, /not ROI or a forecast/);
  assert.match(analyst.results.get('meeting')!.content, /cost per meeting that is unknown/);
  assert.notEqual(analyst.results.get('report')!.is_error, true);

  const report = latestReport(workspaceId, dinner.id)!;
  assert.equal(report.metrics.costPerRegistration?.value, 600, 'the computed numbers are saved with the report');
  assert.equal(report.metrics.totals.counts.attendance, 1);
  assert.equal(listProjectSummaries(workspaceId).find(item => item.project.id === dinner.id)?.hasReport, true);
  // The Analyst only proposes: nothing reaches a later Lead until a person approves it.
  assert.deepEqual(listPreferences(workspaceId), [], 'proposed preferences are not used yet');
  const proposed = readProjectReport(workspaceId, dinner.id).preferences;
  assert.deepEqual(proposed.map(item => [item.statement, item.review]), [['Prefers workshops over booths', 'proposed'], ['Avoid events over $10k', 'proposed']]);
  for (const item of proposed) reviewPreference(workspaceId, item.id, 'approved', 'guest:user_1');
  assert.throws(() => reviewPreference(workspaceId, proposed[0].id, 'rejected', 'guest:user_1'), PreferenceReviewError, 'a decision is final');
  const preferences = listPreferences(workspaceId);
  assert.deepEqual(preferences.map(item => item.statement), ['Prefers workshops over booths', 'Avoid events over $10k']);
  assert.ok(preferences.every(item => item.sourceProjectId === dinner.id && item.reviewedBy === 'guest:user_1'));

  // The client's next project: the Lead's context carries what was learned, and its decision cites it.
  const next = project(workspaceId, 'discover', 'Host a spring event for AI engineers');
  const lead = await run(workspaceId, next.id, 'lead', 'next-lead', [
    [toolCall('concept', 'createEventConcept', { title: 'Agent Builders Workshop', rationale: 'A hands-on workshop for AI engineers. Learned preference applied: Prefers workshops over booths; and we keep it small because we Avoid events over $10k.' })],
  ]);
  const context = JSON.parse(lead.context.slice(lead.context.indexOf('{'))) as { learnedPreferences: Array<{ id: string; statement: string; evidence: string }> };
  assert.deepEqual(context.learnedPreferences.map(item => item.statement), ['Prefers workshops over booths', 'Avoid events over $10k']);
  assert.ok(context.learnedPreferences.every(item => item.evidence.length > 10), 'with their evidence');
  const applied = readWorkspaceSnapshot(workspaceId).events.find(item => item.kind === 'preferences.applied');
  assert.ok(applied, 'the citation is recorded');
  assert.deepEqual([...(applied!.metadata.preferenceIds as string[])].sort(), preferences.map(item => item.id).sort());
  assert.match(applied!.message, /The Lead applied 2 learned preferences: Prefers workshops over booths; Avoid events over \$10k\./);
  assert.deepEqual(citedPreferences('Nothing relevant here.', preferences), []);
});

test('a rejected or unreviewed preference never reaches a later Lead; older unreviewed rows keep working', (t) => {
  const workspaceId = setup(t);
  const kept = insertPreference(workspaceId, { statement: 'Prefers dinners', evidence: 'Two dinners filled.', sourceProjectId: null });
  const dropped = insertPreference(workspaceId, { statement: 'Avoid Fridays', evidence: 'One Friday event was quiet.', sourceProjectId: null });
  insertPreference(workspaceId, { statement: 'Prefers small rooms', evidence: 'Not reviewed yet.', sourceProjectId: null });
  reviewPreference(workspaceId, kept.id, 'approved', 'guest:user_1');
  reviewPreference(workspaceId, dropped.id, 'rejected', 'guest:user_1');
  assert.throws(() => reviewPreference(workspaceId, kept.id, 'approved', ' '), PreferenceReviewError);
  assert.deepEqual(listPreferences(workspaceId).map(item => item.statement), ['Prefers dinners']);
  assert.deepEqual(listPreferences(workspaceId, { includeUnreviewed: true }).map(item => item.review), ['approved', 'rejected', 'proposed']);
  // A preference saved before reviews existed has no review row and stays in use.
  database().prepare(`INSERT INTO workspace_preferences(id, workspace_id, statement, evidence, source_project_id, status, created_at, updated_at) VALUES('pref_legacy', ?, 'Legacy', 'Earlier build', NULL, 'active', '2026-11-01', '2026-11-01')`).run(workspaceId);
  assert.deepEqual(listPreferences(workspaceId).map(item => item.statement), ['Legacy', 'Prefers dinners']);
});
