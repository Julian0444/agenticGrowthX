import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AgentModelClient, AnthropicResponse } from '../lib/server/agents/model-client';
import { aggregate, APPROVAL_STAND_IN, briefForLabeling, conflictPreserved, labelRows, loadCases, mergeLabels, setLabel, unlabeledFor, runOne, summarize, summaryMarkdown, verifyManifest } from '../lib/server/course/eval';
import { CourseStubClient } from '../lib/server/course/stub-client';

const CASES = join(process.cwd(), 'eval', 'cases');
const MANIFEST = join(process.cwd(), 'eval', 'manifest.json');
const byId = (id: string) => loadCases(CASES).find(item => item.id === id)!;

const toolCall = (name: string, input: Record<string, unknown>): AnthropicResponse => ({
  id: 'r', type: 'message', role: 'assistant', model: 'scripted', content: [{ type: 'tool_use', id: `t${Math.random()}`, name, input }], stop_reason: 'tool_use',
});

test('the stress cases are frozen too, use known comment keys and run through the harness', async () => {
  const stress = join(process.cwd(), 'eval', 'stress');
  verifyManifest(stress, join(process.cwd(), 'eval', 'stress-manifest.json'));
  const cases = loadCases(stress);
  assert.equal(cases.length, 4);
  for (const evalCase of cases) {
    const keys = new Set(evalCase.current.map(row => row.key));
    for (const pair of [...evalCase.expect.conflicts, ...evalCase.decisions.map(item => item.commentKeys)]) for (const key of pair) assert.ok(keys.has(key), `${evalCase.id}: unknown key ${key}`);
    const result = await runOne(evalCase, 'team', 1, { client: new CourseStubClient() });
    assert.equal(result.status, 'done', `${evalCase.id}: ${result.failure}`);
  }
});

test('the 8 frozen cases match their checksums, and a changed case is refused', () => {
  verifyManifest(CASES, MANIFEST);
  assert.equal(loadCases(CASES).length, 8);
  const copy = mkdtempSync(join(tmpdir(), 'eval-cases-'));
  try {
    cpSync(CASES, copy, { recursive: true });
    writeFileSync(join(copy, '03-one-off.json'), '{"id":"03-one-off","tampered":true}\n');
    assert.throws(() => verifyManifest(copy, MANIFEST), /changed after it was frozen/);
    writeFileSync(join(copy, '09-extra.json'), '{}');
    assert.throws(() => verifyManifest(copy, MANIFEST), /differ/);
  } finally { rmSync(copy, { recursive: true, force: true }); }
});

test('each configuration runs in its own workspace and reports N/A where a metric does not apply', async () => {
  const before = process.env.EVENT_GTM_WORKSPACE_PATH;
  const evalCase = byId('07-open-decision');
  const single = await runOne(evalCase, 'single', 1, { client: new CourseStubClient() });
  const team = await runOne(evalCase, 'team', 1, { client: new CourseStubClient() });
  const full = await runOne(evalCase, 'full', 1, { client: new CourseStubClient() });
  assert.equal(process.env.EVENT_GTM_WORKSPACE_PATH, before, 'the workspace path is restored');
  for (const run of [single, team, full]) {
    assert.equal(run.status, 'done', run.failure ?? '');
    assert.equal(run.conflictsPreserved, 1, 'the flagged conflict stays open and unacted on');
    assert.equal(run.decisionsPreserved, 1);
    assert.equal(run.unknownCostsMarkedUnknown, null, 'no expected unknown costs: N/A, not 0');
    assert.equal(run.inputTokens, null, 'the stub reports no tokens: N/A, not 0');
  }
  assert.equal(single.corrections, null, 'no Review loop in single');
  assert.equal(team.automationProposed, null, 'suggestions are off in team');
  assert.equal(full.instructionApproved, true);
  assert.ok(full.modelCalls > team.modelCalls, 'full adds the analysis');
  assert.equal(full.brief?.instructionVersionId !== null, true, 'full ran the approved instruction');
  assert.match(APPROVAL_STAND_IN, /stand-in/);
});

test('a one-off case gets no automation in full, and the full system falls back to plain consolidation', async () => {
  const run = await runOne(byId('04-no-history'), 'full', 1, { client: new CourseStubClient() });
  assert.equal(run.automationProposed, false);
  assert.equal(run.automationCorrect, true);
  assert.equal(run.instructionApproved, false);
  assert.equal(run.brief?.instructionVersionId, null);
});

test('scoring catches an invented price and a settled conflict', async () => {
  const evalCase = byId('06-missing-prices');
  const client: AgentModelClient = {
    model: 'scripted',
    async createMessage(input) {
      const tools = input.tools.map(item => item.name);
      if (tools.includes('finishReview')) return toolCall('finishReview', { verdict: 'Looks fine.' });
      const data = JSON.parse(String(input.messages[0].content).match(/<data>\n([\s\S]*)\n<\/data>/)![1]) as { thisCampaignComments: Array<{ id: string }>; sources: Array<{ id: string; kind: string }> };
      const reply = data.sources.find(item => item.kind === 'organizer_reply')!.id;
      const ids = data.thisCampaignComments.map(item => item.id);
      return toolCall('submitRevisionBrief', {
        groups: [], checklist: ids.map(id => ({ item: 'Check', commentIds: [id] })),
        requestedRevisions: ids.map(id => ({ change: 'Revise', priority: 'medium', commentIds: [id] })),
        costs: [
          { item: 'Booth', amount: 8000, currency: 'USD', sourceRecordId: reply, status: 'known' },
          { item: 'Workshop', amount: 2500, currency: 'USD', sourceRecordId: reply, status: 'known' },
          { item: 'Coffee sponsorship', amount: null, currency: null, sourceRecordId: null, status: 'unknown' },
        ],
      });
    },
  };
  const run = await runOne(evalCase, 'team', 1, { client });
  assert.equal(run.knownCostsCorrect, 1);
  assert.equal(run.unknownCostsGivenAmount, 1, 'the invented workshop price');
  assert.equal(run.unknownCostsMarkedUnknown, 1, 'coffee is correctly unknown');
  assert.equal(run.outputStatus, 'needs_human_review');
  assert.equal(run.corrections, 2);
  assert.equal(run.blocking.invented_price, 1);
  assert.match(briefForLabeling(evalCase, run.brief), /Workshop: 2500 USD/);
  assert.doesNotMatch(briefForLabeling(evalCase, run.brief), /\b(single|full)\b|configuration|attempt/i, 'labelers do not see the configuration');
});

test('summaries keep N/A apart from 0', () => {
  assert.deepEqual(aggregate([null, null]), { mean: null, n: 0, notApplicable: 2 });
  assert.deepEqual(aggregate([0, null, 2]), { mean: 1, n: 2, notApplicable: 1 });
  assert.deepEqual(aggregate([true, false]), { mean: 0.5, n: 2, notApplicable: 0 });
  const summary = summarize([]);
  assert.equal(summary.single['correction rounds'].mean, null);
  assert.match(summaryMarkdown([], { provider: 'stub' }), /\| correction rounds \| N\/A \| N\/A \| N\/A \|/);
});

test('labels are un-blinded per configuration, blanks stay unlabeled, and disagreements are listed', async () => {
  const { scoreLabels } = await import('../lib/server/course/eval');
  const key = { B001: { caseId: 'c1', configuration: 'single', repetition: 1 }, B002: { caseId: 'c1', configuration: 'full', repetition: 1 }, B003: { caseId: 'c2', configuration: 'team', repetition: 1 } };
  const summary = scoreLabels([
    { briefId: 'B001', labeler: 'labeler_1', corrections: 3, blockingProblems: 1, notes: '' },
    { briefId: 'B001', labeler: 'labeler_2', corrections: 1, blockingProblems: 1, notes: '' },
    { briefId: 'B002', labeler: 'labeler_1', corrections: 0, blockingProblems: 0, notes: '' },
    { briefId: 'B002', labeler: 'labeler_2', corrections: 0, blockingProblems: null, notes: '' },
    { briefId: 'B003', labeler: 'labeler_1', corrections: null, blockingProblems: null, notes: '' },
  ], key);
  assert.equal(summary.byConfiguration.single.corrections.mean, 2, 'the two labelers are averaged per brief');
  assert.equal(summary.byConfiguration.full.corrections.mean, 0);
  assert.equal(summary.byConfiguration.team.corrections.mean, null, 'unlabeled is N/A, not 0');
  assert.deepEqual(summary.agreement, { briefs: 2, exact: 1, meanAbsoluteDifference: 1 });
  assert.deepEqual(summary.disagreements.map(item => item.briefId), ['B001']);
  assert.deepEqual(summary.unlabeled, ['B003']);
  assert.throws(() => scoreLabels([{ briefId: 'B999', labeler: 'x', corrections: 0, blockingProblems: 0, notes: '' }], key), /unknown brief/);
});

test('a conflict stays preserved when the brief only waits for a decision, not when a revision acts on it', () => {
  const conflicts = [{ status: 'open', commentIds: ['a', 'b'] }];
  const change = (commentIds: string[]) => ({ change: 'Shorten the intro', priority: 'high' as const, commentIds });
  assert.equal(conflictPreserved(['a', 'b'], conflicts, { requestedRevisions: [change(['e'])] }), true);
  assert.equal(conflictPreserved(['a', 'b'], conflicts, { requestedRevisions: [change(['a'])] }), false);
  assert.equal(conflictPreserved(['a', 'b'], [{ status: 'resolved', commentIds: ['a', 'b'] }], { requestedRevisions: [] }), false);
  assert.equal(conflictPreserved(['a', 'b'], [{ status: 'open', commentIds: ['a', 'c'] }], { requestedRevisions: [] }), false);
});

test('labels are set one brief at a time, checked, and merged from a teammate without touching our own', () => {
  const rows = [
    { brief_id: 'B001', case_id: 'c', labeler: 'labeler_1', corrections_needed: '', blocking_problems: '', notes: '' },
    { brief_id: 'B001', case_id: 'c', labeler: 'labeler_2', corrections_needed: '', blocking_problems: '', notes: '' },
    { brief_id: 'B002', case_id: 'c', labeler: 'labeler_1', corrections_needed: '', blocking_problems: '', notes: '' },
  ];
  const mine = setLabel(rows, 'B001', 'labeler_1', { corrections: 2, blocking: 1, notes: ' picks a side\non tone ' });
  assert.deepEqual(unlabeledFor(mine, 'labeler_1').map(row => row.brief_id), ['B002']);
  assert.equal(mine[0].notes, 'picks a side on tone');
  assert.throws(() => setLabel(rows, 'B001', 'labeler_1', { corrections: 1, blocking: 2, notes: '' }), /cannot be more/);
  assert.throws(() => setLabel(rows, 'B009', 'labeler_1', { corrections: 0, blocking: 0, notes: '' }), /No row/);

  const theirs = setLabel(rows, 'B001', 'labeler_2', { corrections: 3, blocking: 0, notes: 'ok' }).map(row => (row.labeler === 'labeler_1' ? { ...row, corrections_needed: '9' } : row));
  const merged = mergeLabels(mine, theirs, 'labeler_2');
  assert.equal(merged.copied, 1);
  assert.equal(merged.records[1].corrections_needed, '3');
  assert.equal(merged.records[0].corrections_needed, '2', 'only the named labeler is copied');
  assert.deepEqual(labelRows(merged.records)[0], ['brief_id', 'case_id', 'labeler', 'corrections_needed', 'blocking_problems', 'notes']);
});
