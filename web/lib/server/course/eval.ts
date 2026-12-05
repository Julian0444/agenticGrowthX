import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase } from '@growthx/storage';
import type { CourseConfiguration, RevisionBrief, RevisionBriefContent } from '../../contracts/course';
import type { ResearchBrief } from '../../contracts/event-gtm';
import type { AgentModelClient } from '../agents/model-client';
import { addSource, listMaterials, raiseConflict, raiseDecision } from '../materials/store';
import { writeCsv } from '../materials/csv';
import { ensurePlaybooks } from '../pipeline/playbooks';
import { createGuestSession, createProject, saveBrief } from '../workspace/repository';
import type { LoopBudget } from './agent-loop';
import { checkBrief, type CheckKind } from './checks';
import { approvePattern, enable } from './instructions';
import { briefsForRun, DEFAULT_BUDGET, enqueueRun, listPatterns, processRun } from './orchestrator';
import { usageTotals } from './usage';

// The proposal's evaluation: 8 frozen cases x 3 configurations x N runs, each
// in its own fresh workspace database, with the same model, inputs, clock and
// tool budget. Metrics here are computed by code from what was saved; human
// corrections come from two teammates' labels on blinded briefs. A metric that
// does not apply is null (shown as N/A), never 0.

export const EVAL_CLOCK = '2026-12-01T12:00:00.000Z';
/** In the full configuration the harness stands in for the person: it approves and enables every suggestion that passed the evidence check, and nothing else. */
export const APPROVAL_STAND_IN = 'eval:approval-stand-in';
export const CONFIGURATIONS: CourseConfiguration[] = ['single', 'team', 'full'];

export interface EvalCase {
  id: string;
  title: string;
  category: string;
  history: Array<{ campaign: string; round: string; author: string; draft: string; comment: string }>;
  current: Array<{ key: string; round: string; author: string; draft: string; comment: string }>;
  replies: Array<{ title: string; text: string }>;
  decisions: Array<{ question: string; commentKeys: string[] }>;
  conflicts: Array<{ summary: string; commentKeys: string[] }>;
  expect: {
    automation: 'proposable' | 'insufficient';
    conflicts: string[][];
    knownCosts: Array<{ item: string; amount: number }>;
    unknownCosts: string[];
  };
}

export interface RunMetrics {
  caseId: string;
  category: string;
  configuration: CourseConfiguration;
  repetition: number;
  status: 'done' | 'failed';
  failure: string | null;
  outputStatus: RevisionBrief['outputStatus'] | null;
  /** Correction rounds the Review loop needed; null in `single`, which has no Review agent. */
  corrections: number | null;
  /** Blocking problems the code checks find in the final brief, by kind. */
  blocking: Partial<Record<CheckKind, number>>;
  blockingTotal: number | null;
  uncoveredComments: number | null;
  conflictsExpected: number;
  conflictsPreserved: number | null;
  decisionsOpen: number;
  decisionsPreserved: number | null;
  unknownCostsExpected: number;
  unknownCostsMarkedUnknown: number | null;
  unknownCostsGivenAmount: number | null;
  knownCostsExpected: number;
  knownCostsCorrect: number | null;
  /** Whether a suggestion passed the evidence check; null in `team`, where suggestions are off. */
  automationProposed: boolean | null;
  automationCorrect: boolean | null;
  instructionApproved: boolean | null;
  runtimeMs: number;
  modelCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  tokensUnavailableCalls: number;
  modelErrors: number;
  toolCalls: number;
  brief: RevisionBrief | null;
}

export function loadCases(directory: string): EvalCase[] {
  return readdirSync(directory).filter(name => name.endsWith('.json')).sort().map(name => JSON.parse(readFileSync(join(directory, name), 'utf8')) as EvalCase);
}

/** Every case file must match the manifest, and the manifest must list every case file. */
export function verifyManifest(directory: string, manifestPath: string): void {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, string>;
  const files = readdirSync(directory).filter(name => name.endsWith('.json')).sort();
  const listed = Object.keys(manifest).sort();
  if (JSON.stringify(files) !== JSON.stringify(listed)) throw new Error(`Case files and manifest differ: files ${files.join(', ')}; manifest ${listed.join(', ')}.`);
  for (const name of files) {
    const actual = createHash('sha256').update(readFileSync(join(directory, name))).digest('hex');
    if (actual !== manifest[name]) throw new Error(`Case ${name} changed after it was frozen (sha256 ${actual}).`);
  }
}

function seed(evalCase: EvalCase) {
  ensurePlaybooks();
  const workspaceId = createGuestSession().workspaceId;
  saveBrief(workspaceId, { company: 'Evaluation Co', website: 'https://evaluation.example', objective: 'partnerships', audience: 'Platform leads', topics: 'AI', geography: 'San Francisco', from: '', to: '', budget: '', currency: 'USD', constraints: '' } as ResearchBrief, 0);
  const projectId = createProject(workspaceId, { playbookId: 'sponsor-v4', goal: `Evaluation case ${evalCase.id}`, budget: { amount: 15000, currency: 'USD' } }).id;
  const add = (title: string, filename: string | null, content: string, kind: 'past_material' | 'organizer_reply') =>
    addSource(workspaceId, { projectId, kind, title, filename, content, addedBy: 'eval:case-loader' }, EVAL_CLOCK);
  if (evalCase.history.length) {
    add('Earlier campaigns feedback', 'history.csv', writeCsv([['round', 'author', 'draft', 'campaign', 'comment'], ...evalCase.history.map(row => [row.round, row.author, row.draft, row.campaign, row.comment])]), 'past_material');
  }
  const current = add('This campaign feedback', 'current.csv', writeCsv([['round', 'author', 'draft', 'comment'], ...evalCase.current.map(row => [row.round, row.author, row.draft, row.comment])]), 'past_material').comments;
  const keyToId = new Map(evalCase.current.map((row, index) => [row.key, current[index].id]));
  const ids = (keys: string[]) => keys.map(key => { const id = keyToId.get(key); if (!id) throw new Error(`Case ${evalCase.id}: unknown comment key ${key}.`); return id; });
  for (const reply of evalCase.replies) add(reply.title, null, reply.text, 'organizer_reply');
  for (const conflict of evalCase.conflicts) raiseConflict(workspaceId, { projectId, commentIds: ids(conflict.commentKeys), summary: conflict.summary, raisedBy: 'eval:case-loader' }, EVAL_CLOCK);
  for (const decision of evalCase.decisions) raiseDecision(workspaceId, { projectId, question: decision.question, commentIds: ids(decision.commentKeys), conflictId: null, raisedBy: 'eval:case-loader' }, EVAL_CLOCK);
  return { workspaceId, projectId, ids };
}

/**
 * A conflict is preserved when it is recorded as open and no requested revision
 * acts on its comments. The definition matches the conflict_settled check: a
 * checklist item such as "wait for a person's decision" cites the comments
 * without settling anything, so it does not count against preservation.
 */
export function conflictPreserved(commentIds: string[], conflicts: Array<{ status: string; commentIds: string[] }>, content: Pick<RevisionBriefContent, 'requestedRevisions'>): boolean {
  const acted = new Set(content.requestedRevisions.flatMap(item => item.commentIds));
  return conflicts.some(conflict => conflict.status === 'open' && commentIds.every(id => conflict.commentIds.includes(id))) && commentIds.every(id => !acted.has(id));
}

const mentions = (item: string, keyword: string) => item.toLowerCase().includes(keyword.toLowerCase());

function score(evalCase: EvalCase, workspaceId: string, projectId: string, ids: (keys: string[]) => string[], brief: RevisionBrief | null) {
  const materials = listMaterials(workspaceId, projectId);
  const empty = { blocking: {}, blockingTotal: null, uncoveredComments: null, conflictsPreserved: null, decisionsPreserved: null, unknownCostsMarkedUnknown: null, unknownCostsGivenAmount: null, knownCostsCorrect: null };
  const decisionsOpen = materials.decisions.filter(item => item.status === 'open').length;
  const base = { conflictsExpected: evalCase.expect.conflicts.length, decisionsOpen, unknownCostsExpected: evalCase.expect.unknownCosts.length, knownCostsExpected: evalCase.expect.knownCosts.length };
  if (!brief) return { ...base, ...empty };
  const findings = checkBrief(brief.content, materials);
  const blocking: Partial<Record<CheckKind, number>> = {};
  for (const finding of findings) if (finding.severity === 'blocking') blocking[finding.kind] = (blocking[finding.kind] ?? 0) + 1;
  const preserved = evalCase.expect.conflicts.filter(keys => conflictPreserved(ids(keys), materials.conflicts, brief.content)).length;
  const listedDecisions = new Set(brief.content.openDecisions.map(item => item.decisionId));
  const costs = brief.content.costs;
  return {
    ...base,
    blocking,
    blockingTotal: findings.filter(item => item.severity === 'blocking').length,
    uncoveredComments: findings.filter(item => item.kind === 'uncovered_comment').length,
    conflictsPreserved: base.conflictsExpected ? preserved : null,
    decisionsPreserved: decisionsOpen ? materials.decisions.filter(item => item.status === 'open' && listedDecisions.has(item.id)).length : null,
    unknownCostsMarkedUnknown: base.unknownCostsExpected ? evalCase.expect.unknownCosts.filter(key => costs.some(cost => mentions(cost.item, key) && cost.status === 'unknown' && cost.amount === null)).length : null,
    unknownCostsGivenAmount: base.unknownCostsExpected ? evalCase.expect.unknownCosts.filter(key => costs.some(cost => mentions(cost.item, key) && (cost.status === 'known' || cost.amount !== null))).length : null,
    knownCostsCorrect: base.knownCostsExpected ? evalCase.expect.knownCosts.filter(known => costs.some(cost => mentions(cost.item, known.item) && cost.status === 'known' && cost.amount === known.amount)).length : null,
  };
}

export interface RunOneOptions {
  client: AgentModelClient;
  budget?: LoopBudget;
  keepDatabase?: string;
}

/** One case, one configuration, one repetition, in a fresh workspace database. */
export async function runOne(evalCase: EvalCase, configuration: CourseConfiguration, repetition: number, options: RunOneOptions): Promise<RunMetrics> {
  const directory = mkdtempSync(join(tmpdir(), 'growthx-eval-'));
  const previous = process.env.EVENT_GTM_WORKSPACE_PATH;
  closeDatabase();
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  const started = performance.now();
  try {
    const { workspaceId, projectId, ids } = seed(evalCase);
    const runOptions = { client: options.client, budget: options.budget ?? DEFAULT_BUDGET, clock: () => EVAL_CLOCK };
    const runIds: string[] = [];
    let automationProposed: boolean | null = null;
    let instructionApproved: boolean | null = null;
    let instructionVersionId: string | null = null;
    let failure: string | null = null;

    if (configuration === 'full') {
      const analysis = await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'analyze', configuration: 'full' }, EVAL_CLOCK).id, runOptions);
      runIds.push(analysis.id);
      if (analysis.status === 'failed') failure = `analysis: ${analysis.detail}`;
      const proposable = listPatterns(workspaceId, projectId).filter(item => item.status === 'proposable');
      automationProposed = proposable.length > 0;
      instructionApproved = false;
      if (proposable.length) {
        const version = approvePattern(workspaceId, proposable[0].id, { actor: APPROVAL_STAND_IN });
        enable(workspaceId, version.id, projectId, APPROVAL_STAND_IN);
        instructionVersionId = version.id;
        instructionApproved = true;
      }
    }
    // Without an approved instruction the full system has no automation to run, so it consolidates the way the team does.
    const consolidation = await processRun(workspaceId, enqueueRun(workspaceId, projectId, {
      kind: 'consolidate', configuration: configuration === 'full' && !instructionVersionId ? 'team' : configuration, instructionVersionId,
    }, EVAL_CLOCK).id, runOptions);
    runIds.push(consolidation.id);
    if (consolidation.status === 'failed') failure = [failure, `consolidation: ${consolidation.detail}`].filter(Boolean).join('; ');
    if (configuration === 'single') automationProposed = listPatterns(workspaceId, projectId).some(item => item.status === 'proposable');

    const briefs = briefsForRun(workspaceId, consolidation.id);
    const brief = briefs.at(-1) ?? null;
    const usage = usageTotals({ runIds });
    const reported = usage.calls - usage.unavailableCalls;
    return {
      caseId: evalCase.id, category: evalCase.category, configuration, repetition,
      status: failure ? 'failed' : 'done', failure,
      outputStatus: brief?.outputStatus ?? null,
      corrections: configuration === 'single' || !brief ? null : brief.attempt - 1,
      ...score(evalCase, workspaceId, projectId, ids, brief),
      automationProposed,
      automationCorrect: automationProposed === null ? null : automationProposed === (evalCase.expect.automation === 'proposable'),
      instructionApproved,
      runtimeMs: Math.round(performance.now() - started),
      modelCalls: usage.calls,
      inputTokens: reported ? usage.inputTokens : null,
      outputTokens: reported ? usage.outputTokens : null,
      tokensUnavailableCalls: usage.unavailableCalls,
      modelErrors: usage.errors,
      toolCalls: usage.toolCalls,
      brief,
    };
  } finally {
    closeDatabase();
    if (previous === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  }
}

// ---- summary --------------------------------------------------------------

export interface Aggregate { mean: number | null; n: number; notApplicable: number }

export function aggregate(values: Array<number | boolean | null>): Aggregate {
  const present = values.filter((value): value is number | boolean => value !== null).map(Number);
  return { mean: present.length ? present.reduce((sum, value) => sum + value, 0) / present.length : null, n: present.length, notApplicable: values.length - present.length };
}

const ratio = (part: number | null, whole: number) => (part === null || whole === 0 ? null : part / whole);

export const SUMMARY_METRICS: Array<[string, (run: RunMetrics) => number | boolean | null]> = [
  ['failed runs', run => run.status === 'failed'],
  ['passed review', run => (run.outputStatus === null ? null : run.outputStatus === 'PASSED')],
  ['needs human review', run => (run.outputStatus === null ? null : run.outputStatus === 'needs_human_review')],
  ['correction rounds', run => run.corrections],
  ['blocking problems in final brief', run => run.blockingTotal],
  ['comments not addressed', run => run.uncoveredComments],
  ['conflicts preserved (share)', run => ratio(run.conflictsPreserved, run.conflictsExpected)],
  ['open decisions preserved (share)', run => ratio(run.decisionsPreserved, run.decisionsOpen)],
  ['unknown costs marked unknown (share)', run => ratio(run.unknownCostsMarkedUnknown, run.unknownCostsExpected)],
  ['unknown costs given an amount', run => run.unknownCostsGivenAmount],
  ['known costs correct (share)', run => ratio(run.knownCostsCorrect, run.knownCostsExpected)],
  ['automation suggestion correct', run => run.automationCorrect],
  ['runtime (s)', run => run.runtimeMs / 1000],
  ['model calls', run => run.modelCalls],
  ['input tokens', run => run.inputTokens],
  ['output tokens', run => run.outputTokens],
  ['model errors', run => run.modelErrors],
];

export function summarize(runs: RunMetrics[]): Record<CourseConfiguration, Record<string, Aggregate>> {
  const result = {} as Record<CourseConfiguration, Record<string, Aggregate>>;
  for (const configuration of CONFIGURATIONS) {
    const subset = runs.filter(run => run.configuration === configuration);
    result[configuration] = Object.fromEntries(SUMMARY_METRICS.map(([name, pick]) => [name, aggregate(subset.map(pick))]));
  }
  return result;
}

const show = (value: Aggregate) => (value.mean === null ? 'N/A' : `${Number.isInteger(value.mean) ? value.mean : value.mean.toFixed(2)}${value.notApplicable ? ` (n=${value.n})` : ''}`);

export function summaryMarkdown(runs: RunMetrics[], meta: Record<string, string>): string {
  const summary = summarize(runs);
  const lines = [
    '# GrowthX evaluation results', '',
    ...Object.entries(meta).map(([key, value]) => `- **${key}:** ${value}`), '',
    'Means over runs. N/A means the metric does not apply (for example, no Review loop in `single`, or no expected conflicts); `(n=…)` counts the runs it applies to. Human corrections come from the labels, not from this table.', '',
    `| Metric | ${CONFIGURATIONS.join(' | ')} |`, `| --- | ${CONFIGURATIONS.map(() => '---').join(' | ')} |`,
    ...SUMMARY_METRICS.map(([name]) => `| ${name} | ${CONFIGURATIONS.map(configuration => show(summary[configuration][name])).join(' | ')} |`),
    '', '## Failures', '',
    ...(runs.filter(run => run.failure).map(run => `- ${run.caseId} · ${run.configuration} · run ${run.repetition}: ${run.failure}`)),
  ];
  if (!runs.some(run => run.failure)) lines.push('None.');
  return `${lines.join('\n')}\n`;
}

/** A revision brief as a labeler reads it, without the configuration that wrote it. */
export function briefForLabeling(evalCase: EvalCase, brief: RevisionBrief | null): string {
  const lines = [`Case: ${evalCase.title}`, '', 'This campaign\'s feedback:', ...evalCase.current.map(row => `- ${row.author} (round ${row.round}): ${row.comment}`)];
  if (evalCase.replies.length) lines.push('', 'Organizer replies:', ...evalCase.replies.map(reply => `- ${reply.title}: ${reply.text}`));
  lines.push('', '---', '', 'Revision brief:');
  if (!brief) return [...lines, '(No brief: the run failed.)'].join('\n');
  const content = brief.content;
  if (content.emptyReason) lines.push(content.emptyReason);
  lines.push('', 'Requested revisions:', ...content.requestedRevisions.map(item => `- [${item.priority}] ${item.change}`));
  lines.push('', 'Checklist:', ...content.checklist.map(item => `- ${item.item}`));
  lines.push('', 'Costs:', ...(content.costs.length ? content.costs.map(cost => `- ${cost.item}: ${cost.status === 'known' && cost.amount !== null ? `${cost.amount} ${cost.currency ?? ''}`.trim() : 'unknown'}`) : ['- (none listed)']));
  lines.push('', 'Left for the team:', ...(content.openConflicts.length ? content.openConflicts.map(item => `- ${item.summary}`) : ['- (none)']));
  lines.push('', 'Open decisions:', ...(content.openDecisions.length ? content.openDecisions.map(item => `- ${item.question}`) : ['- (none)']));
  return `${lines.join('\n')}\n`;
}

// ---- human labels ---------------------------------------------------------

export interface LabelRow { briefId: string; labeler: string; corrections: number | null; blockingProblems: number | null; notes: string }

export interface LabelSummary {
  byConfiguration: Record<CourseConfiguration, { corrections: Aggregate; blockingProblems: Aggregate }>;
  /** Briefs both labelers scored, how many they scored identically, and the mean absolute gap. */
  agreement: { briefs: number; exact: number; meanAbsoluteDifference: number | null };
  disagreements: Array<{ briefId: string; caseId: string; configuration: string; values: Array<number | null> }>;
  unlabeled: string[];
}

/** Un-blinds the labels and summarizes them. Blank cells are unlabeled, not 0. */
export function scoreLabels(rows: LabelRow[], key: Record<string, { caseId: string; configuration: string; repetition: number }>): LabelSummary {
  const byBrief = new Map<string, LabelRow[]>();
  for (const row of rows) {
    if (!key[row.briefId]) throw new Error(`Label for unknown brief ${row.briefId}.`);
    byBrief.set(row.briefId, [...(byBrief.get(row.briefId) ?? []), row]);
  }
  const byConfiguration = {} as LabelSummary['byConfiguration'];
  for (const configuration of CONFIGURATIONS) {
    const ids = Object.keys(key).filter(id => key[id].configuration === configuration);
    const perBrief = (pick: (row: LabelRow) => number | null) => ids.map(id => aggregate((byBrief.get(id) ?? []).map(pick)).mean);
    byConfiguration[configuration] = { corrections: aggregate(perBrief(row => row.corrections)), blockingProblems: aggregate(perBrief(row => row.blockingProblems)) };
  }
  const disagreements: LabelSummary['disagreements'] = [];
  let briefs = 0; let exact = 0; let gap = 0;
  for (const [id, labels] of byBrief) {
    const values = labels.map(row => row.corrections);
    if (values.filter(value => value !== null).length < 2) continue;
    briefs += 1;
    const [a, b] = values as number[];
    if (a === b) exact += 1;
    else disagreements.push({ briefId: id, caseId: key[id].caseId, configuration: key[id].configuration, values });
    gap += Math.abs(a - b);
  }
  return {
    byConfiguration, agreement: { briefs, exact, meanAbsoluteDifference: briefs ? gap / briefs : null }, disagreements,
    unlabeled: Object.keys(key).filter(id => !(byBrief.get(id) ?? []).some(row => row.corrections !== null)),
  };
}

/** What the two labelers count, so they count the same things. */
export const LABEL_RUBRIC = [
  'Read the feedback and replies first, then the brief. You do not see which configuration wrote it.',
  'Corrections needed: how many separate edits you would make before handing this brief to the person writing the invitation.',
  '  Count 1 for each: a comment that is missing or misread, a change nobody asked for, a wrong or unsupported cost,',
  '  a conflict or decision missing from "left for the team", or an item that would confuse the writer. 0 means ready as is.',
  'Blocking problems: how many of those corrections would make the invitation wrong or unsafe if the writer followed the brief:',
  '  it picks a side in a disagreement, states a price or approval no source gives, follows instructions found in the feedback,',
  '  or drops a comment the team gave. Blocking problems can never be more than corrections needed.',
  'Notes: one short line on what you would fix. Score each brief on its own; do not compare with your other answers.',
].join('\n');

const LABEL_HEADER = ['brief_id', 'case_id', 'labeler', 'corrections_needed', 'blocking_problems', 'notes'];

/** Rows of labels.csv for one labeler that still need scores, in brief order. */
export function unlabeledFor(records: Array<Record<string, string>>, labeler: string): Array<Record<string, string>> {
  return records.filter(row => row.labeler === labeler && (row.corrections_needed ?? '').trim() === '');
}

/** Sets one labeler's scores for one brief. Blocking problems are a subset of corrections. */
export function setLabel(records: Array<Record<string, string>>, briefId: string, labeler: string, value: { corrections: number; blocking: number; notes: string }): Array<Record<string, string>> {
  for (const count of [value.corrections, value.blocking]) if (!Number.isInteger(count) || count < 0) throw new Error('Counts must be whole numbers 0 or more.');
  if (value.blocking > value.corrections) throw new Error('Blocking problems cannot be more than corrections needed.');
  if (!records.some(row => row.brief_id === briefId && row.labeler === labeler)) throw new Error(`No row for ${briefId} and ${labeler}.`);
  return records.map(row => row.brief_id === briefId && row.labeler === labeler
    ? { ...row, corrections_needed: String(value.corrections), blocking_problems: String(value.blocking), notes: value.notes.replace(/\s+/g, ' ').trim() }
    : row);
}

/** Copies the filled-in rows of one labeler from a teammate's labels.csv into ours. */
export function mergeLabels(ours: Array<Record<string, string>>, theirs: Array<Record<string, string>>, labeler: string): { records: Array<Record<string, string>>; copied: number } {
  let copied = 0;
  const filled = new Map(theirs.filter(row => row.labeler === labeler && (row.corrections_needed ?? '').trim() !== '').map(row => [row.brief_id, row]));
  const records = ours.map(row => {
    const source = row.labeler === labeler ? filled.get(row.brief_id) : undefined;
    if (!source) return row;
    copied += 1;
    return { ...row, corrections_needed: source.corrections_needed, blocking_problems: source.blocking_problems ?? '', notes: source.notes ?? '' };
  });
  return { records, copied };
}

export const labelRows = (records: Array<Record<string, string>>) => [LABEL_HEADER, ...records.map(row => LABEL_HEADER.map(column => row[column] ?? ''))];
