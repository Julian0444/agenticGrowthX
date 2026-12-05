import test from 'node:test';
import assert from 'node:assert/strict';
import type { CourseRun, InstructionVersion, RevisionBrief, WorkflowPattern } from '../lib/contracts/course';
import type { ConflictRecord, FeedbackComment, ProjectMaterials } from '../lib/contracts/materials';
import { nextStep, type WorkflowView } from '../lib/materials/next-step';

const T0 = '2026-12-01T10:00:00.000Z';
const T1 = '2026-12-01T11:00:00.000Z';
const T2 = '2026-12-01T12:00:00.000Z';

function comment(id: string, createdAt = T0): FeedbackComment {
  return { id, projectId: 'p', sourceRecordId: 's', campaignLabel: null, reviewRound: '1', draftLabel: 'invite v1', author: 'Ana', authorKind: 'human', body: 'Move the date up.', createdAt };
}
function materials(over: Partial<ProjectMaterials> = {}): ProjectMaterials {
  return { sources: [], comments: [comment('c1'), comment('c2')], conflicts: [], decisions: [], ...over };
}
function workflow(over: Partial<WorkflowView> = {}): WorkflowView {
  return { patterns: [], instructions: [], briefs: [], runs: [], ...over };
}
function run(over: Partial<CourseRun>): CourseRun {
  return { id: 'r', projectId: 'p', kind: 'analyze', configuration: 'full', instructionVersionId: null, status: 'done', detail: null, createdAt: T0, updatedAt: T0, ...over };
}
function pattern(over: Partial<WorkflowPattern> = {}): WorkflowPattern {
  return { id: 'pat', projectId: 'p', runId: 'r', taskType: 'invitation feedback review', intent: 'merge', automationType: 'feedback_consolidation', basis: 'campaign', independentCount: 2, status: 'proposable', reason: 'Seen in 2 separate campaigns.', examples: [], instructionText: 'Merge the feedback.', createdAt: T0, ...over };
}
function instruction(over: Partial<InstructionVersion & { enabledHere: boolean }> = {}): InstructionVersion & { enabledHere: boolean } {
  return { id: 'iv', instructionId: 'i', version: 1, text: 'Merge the feedback.', automationType: 'feedback_consolidation', scope: 'project', originProjectId: 'p', status: 'approved', enabledProjectIds: ['p'], createdBy: 'me', createdAt: T0, history: [{ action: 'approve', projectId: 'p', actor: 'me', note: null, createdAt: T0 }], enabledHere: true, ...over };
}
function brief(over: Partial<RevisionBrief> = {}): RevisionBrief {
  return {
    id: 'b', projectId: 'p', runId: 'r', instructionVersionId: 'iv', attempt: 1, outputStatus: 'PASSED', findings: [], createdAt: T1,
    content: { groups: [], requestedRevisions: [], checklist: [], costs: [], openConflicts: [], openDecisions: [], approvedDecisions: [], resolvedConflicts: [], emptyReason: null },
    ...over,
  };
}
function conflict(over: Partial<ConflictRecord> = {}): ConflictRecord {
  return { id: 'cf', projectId: 'p', summary: 'Tone', commentIds: ['c1', 'c2'], raisedBy: 'me', status: 'open', resolution: null, resolvedBy: null, resolvedAt: null, createdAt: T0, ...over };
}

test('with no feedback the next step is adding it', () => {
  const next = nextStep(materials({ comments: [] }), workflow());
  assert.equal(next.step, 1);
  assert.equal(next.action.kind, 'add_feedback');
  assert.deepEqual(next.steps.map(item => item.status), ['now', 'todo', 'todo', 'todo']);
});

test('with feedback and no suggestion the next step is finding the repeated step', () => {
  const next = nextStep(materials(), workflow());
  assert.equal(next.step, 2);
  assert.equal(next.action.kind, 'analyze');
  assert.equal(next.steps[0].status, 'done');
});

test('a running agent is shown as working, with nothing to click', () => {
  const analyzing = nextStep(materials(), workflow({ runs: [run({ status: 'running' })] }));
  assert.equal(analyzing.mode, 'working');
  assert.equal(analyzing.step, 2);
  assert.equal(analyzing.action.kind, 'none');
  const writing = nextStep(materials(), workflow({ runs: [run({ kind: 'consolidate', status: 'queued' })], instructions: [instruction()] }));
  assert.equal(writing.step, 3);
  assert.equal(writing.mode, 'working');
});

test('a proposable suggestion waits for a person to approve it', () => {
  const next = nextStep(materials(), workflow({ patterns: [pattern()] }));
  assert.equal(next.mode, 'waiting');
  assert.deepEqual(next.action, { kind: 'approve_pattern', patternId: 'pat', instructionText: 'Merge the feedback.' });
});

test('thin history asks for more feedback instead of suggesting anything', () => {
  const next = nextStep(materials(), workflow({ patterns: [pattern({ status: 'insufficient_evidence', reason: 'Seen in 1 campaign.' })] }));
  assert.equal(next.action.kind, 'analyze');
  assert.match(next.body, /at least two earlier campaigns/);
});

test('an approved instruction that is not on here must be turned on before anything runs', () => {
  const next = nextStep(materials(), workflow({ patterns: [pattern()], instructions: [instruction({ enabledHere: false, enabledProjectIds: [] })] }));
  assert.deepEqual(next.action, { kind: 'enable', instructionId: 'iv' });
});

test('a disabled or revoked instruction never counts as runnable', () => {
  for (const status of ['disabled', 'revoked'] as const) {
    const next = nextStep(materials(), workflow({ instructions: [instruction({ status })] }));
    assert.notEqual(next.action.kind, 'write_brief', status);
  }
});

test('a disabled instruction explains how to restore it instead of starting over', () => {
  const next = nextStep(materials(), workflow({ patterns: [pattern()], instructions: [instruction({ status: 'disabled' })] }));
  assert.equal(next.action.kind, 'none');
  assert.match(next.body, /Restore it under Instructions and history/);
});

test('an enabled instruction with no brief leads to writing one', () => {
  const next = nextStep(materials(), workflow({ instructions: [instruction()] }));
  assert.equal(next.step, 3);
  assert.deepEqual(next.action, { kind: 'write_brief', instructionId: 'iv' });
});

test('feedback added after the brief asks for a new brief', () => {
  const next = nextStep(materials({ comments: [comment('c1'), comment('c3', T2)] }), workflow({ instructions: [instruction()], briefs: [brief()] }));
  assert.equal(next.action.kind, 'write_brief');
  assert.match(next.title, /New feedback/);
});

test('a decision settled after the brief asks for a new brief', () => {
  const settled = conflict({ status: 'resolved', resolution: 'Formal', resolvedBy: 'me', resolvedAt: T2 });
  const next = nextStep(materials({ conflicts: [settled] }), workflow({ instructions: [instruction()], briefs: [brief()] }));
  assert.equal(next.action.kind, 'write_brief');
  assert.match(next.title, /decisions/);
});

test('a brief that failed review waits for a person', () => {
  const failed = brief({ outputStatus: 'needs_human_review', findings: [{ id: 'f', briefId: 'b', severity: 'blocking', foundBy: 'review_agent', problem: 'Invented approval', evidence: 'c1', responsible: 'workflow', createdAt: T1 }] });
  const next = nextStep(materials(), workflow({ instructions: [instruction()], briefs: [failed] }));
  assert.equal(next.mode, 'waiting');
  assert.match(next.body, /1 blocking problem/);
});

test('open conflicts after a passed brief are left for a person; none left means done', () => {
  const open = nextStep(materials({ conflicts: [conflict()] }), workflow({ instructions: [instruction()], briefs: [brief()] }));
  assert.equal(open.step, 4);
  assert.equal(open.action.kind, 'decide');
  const done = nextStep(materials(), workflow({ instructions: [instruction()], briefs: [brief()] }));
  assert.equal(done.mode, 'done');
  assert.ok(done.steps.every(item => item.status === 'done'));
});

test('a superseded brief is ignored', () => {
  const next = nextStep(materials(), workflow({ instructions: [instruction()], briefs: [brief({ outputStatus: 'superseded' })] }));
  assert.equal(next.action.kind, 'write_brief');
  assert.match(next.title, /Write the revision brief/);
});

test('a failed last run is reported with its reason', () => {
  const next = nextStep(materials(), workflow({ runs: [run({ kind: 'consolidate', status: 'failed', detail: 'fetch failed' })], instructions: [instruction()] }));
  assert.match(next.failure ?? '', /revision brief didn’t finish: fetch failed/);
  assert.equal(next.action.kind, 'write_brief');
});
