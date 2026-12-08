import { randomUUID } from 'node:crypto';
import { database as db, transaction as withTransaction } from '@growthx/storage';
import type { CourseConfiguration, CourseRun, OutputStatus, PatternExample, ReviewFinding, RevisionBrief, RevisionBriefContent, WorkflowPattern } from '../../contracts/course';
import type { FeedbackComment, ProjectMaterials } from '../../contracts/materials';
import type { AgentModelClient } from '../agents/model-client';
import { listMaterials, raiseConflict } from '../materials/store';
import { runAgentLoop, type LoopBudget } from './agent-loop';
import {
  addFindingTool, commentView, finishAnalysisTool, finishReviewTool, proposePatternTool, raiseConflictTool, REVIEW_PROMPT, SINGLE_AGENT_PROMPT, sourceView,
  submitBriefTool, WORKFLOW_ANALYSIS_PROMPT, WORKFLOW_CONSOLIDATION_PROMPT,
  type StagedConflict, type StagedFinding, type StagedPattern, type SubmittedBrief,
} from './agents';
import { checkBrief } from './checks';
import { judgeEvidence } from './evidence';
import { authorizeExecution, InstructionError } from './instructions';
import { NOT_ARCHIVED } from './reset';
import { instrumented } from './usage';

// The deterministic orchestrator for the course flow. It is plain code, not a
// model: it decides which agent runs, enforces limits, validates and commits
// staged output, runs the review and at most two corrections, and records a
// visible end state. Configurations:
//   single: one agent with the union of the tools, no Review agent;
//   team:   Workflow (consolidation) + Review, with workflow suggestions off;
//   full:   the four-agent design: Workflow analysis, an approved instruction, consolidation + Review.

export const MAX_CORRECTIONS = 2;
export const DEFAULT_BUDGET: LoopBudget = { maxRounds: 6, maxToolCalls: 14 };
export const DEFAULT_INSTRUCTION = 'After each review round, consolidate the invitation feedback into one revision brief: combine duplicate comments, list each requested change with its source comments, flag disagreements for the team, and keep unknown costs unknown.';

export class CourseRunError extends Error {
  readonly code = 'COURSE_RUN';
}

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();
const text = (record: Row, key: string) => record[key] == null ? null : String(record[key]);

function mapRun(row: Row): CourseRun {
  return {
    id: String(row.id), projectId: String(row.project_id), kind: row.kind as CourseRun['kind'], configuration: row.configuration as CourseConfiguration,
    instructionVersionId: text(row, 'instruction_version_id'), status: row.status as CourseRun['status'], detail: text(row, 'detail'),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

export function readRun(workspaceId: string, runId: string): CourseRun {
  const row = db().prepare('SELECT * FROM course_runs WHERE id = ? AND workspace_id = ?').get(runId, workspaceId) as Row | undefined;
  if (!row) throw new CourseRunError('That run is not in this workspace.');
  return mapRun(row);
}

export function listRuns(workspaceId: string, projectId: string): CourseRun[] {
  return (db().prepare(`SELECT * FROM course_runs WHERE workspace_id = ? AND project_id = ? AND ${NOT_ARCHIVED} ORDER BY created_at DESC, rowid DESC LIMIT 50`).all(workspaceId, projectId) as Row[]).map(mapRun);
}

/** Queue a run. A `full` consolidation must name an instruction that is approved and enabled for the project right now. */
export function enqueueRun(workspaceId: string, projectId: string, input: { kind: CourseRun['kind']; configuration: CourseConfiguration; instructionVersionId?: string | null }, at = now()): CourseRun {
  if (!db().prepare('SELECT 1 FROM projects WHERE id = ? AND workspace_id = ?').get(projectId, workspaceId)) throw new CourseRunError('That project is not in this workspace.');
  if (!['analyze', 'consolidate'].includes(input.kind)) throw new CourseRunError('Unknown run kind.');
  if (!['single', 'team', 'full'].includes(input.configuration)) throw new CourseRunError('Unknown configuration.');
  if (input.kind === 'analyze' && input.configuration !== 'full') throw new CourseRunError('Workflow analysis is part of the full configuration only.');
  const instructionVersionId = input.instructionVersionId ?? null;
  if (input.kind === 'consolidate' && input.configuration === 'full') {
    if (!instructionVersionId) throw new CourseRunError('Choose an approved instruction to run.');
    authorizeExecution(workspaceId, instructionVersionId, projectId);
  }
  const id = `courserun_${randomUUID()}`;
  db().prepare(`INSERT INTO course_runs(id, workspace_id, project_id, kind, configuration, instruction_version_id, status, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, 'queued', ?, ?)`)
    .run(id, workspaceId, projectId, input.kind, input.configuration, instructionVersionId, at, at);
  return readRun(workspaceId, id);
}

/** Lease the oldest queued run, across workspaces. */
export function claimNextRun(owner: string): { workspaceId: string; runId: string } | null {
  return withTransaction(() => {
    const row = db().prepare(`SELECT id, workspace_id FROM course_runs WHERE status = 'queued' ORDER BY created_at, rowid LIMIT 1`).get() as Row | undefined;
    if (!row) return null;
    const changed = db().prepare(`UPDATE course_runs SET status = 'running', lease_owner = ?, updated_at = ? WHERE id = ? AND status = 'queued'`).run(owner, now(), String(row.id)).changes;
    return Number(changed) ? { workspaceId: String(row.workspace_id), runId: String(row.id) } : null;
  });
}

export function failRun(runId: string, detail: string): void { finishRun(runId, 'failed', detail); }

function finishRun(runId: string, status: 'done' | 'failed', detail: string): void {
  db().prepare('UPDATE course_runs SET status = ?, detail = ?, updated_at = ? WHERE id = ?').run(status, detail.slice(0, 20_000), now(), runId);
}

// ---- patterns -------------------------------------------------------------

function mapPattern(row: Row): WorkflowPattern {
  return {
    id: String(row.id), projectId: String(row.project_id), runId: String(row.run_id), taskType: String(row.task_type), intent: String(row.intent),
    automationType: String(row.automation_type), basis: row.basis == null ? null : row.basis as WorkflowPattern['basis'], independentCount: Number(row.independent_count),
    status: row.status as WorkflowPattern['status'], reason: String(row.reason), examples: JSON.parse(String(row.examples_json)) as PatternExample[],
    instructionText: String(row.instruction_text), createdAt: String(row.created_at),
  };
}

export function listPatterns(workspaceId: string, projectId: string): WorkflowPattern[] {
  return (db().prepare(`SELECT * FROM workflow_patterns WHERE workspace_id = ? AND project_id = ? AND ${NOT_ARCHIVED} ORDER BY created_at DESC, rowid DESC`).all(workspaceId, projectId) as Row[]).map(mapPattern);
}

function commitPatterns(workspaceId: string, projectId: string, runId: string, staged: StagedPattern[], comments: FeedbackComment[], at: string): WorkflowPattern[] {
  const saved: WorkflowPattern[] = [];
  for (const item of staged) {
    const verdict = judgeEvidence(item.examples, comments, item.automationType);
    const reason = verdict.invalid.length ? `${verdict.reason} Excluded: ${verdict.invalid.join(' ')}` : verdict.reason;
    const id = `pattern_${randomUUID()}`;
    db().prepare(`INSERT INTO workflow_patterns(id, workspace_id, project_id, run_id, task_type, intent, automation_type, basis, independent_count, status, reason, examples_json, instruction_text, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, workspaceId, projectId, runId, item.taskType, item.intent, item.automationType, verdict.basis, verdict.independentCount, verdict.status, reason,
        JSON.stringify(verdict.examples), item.instructionText, at);
    saved.push(mapPattern(db().prepare('SELECT * FROM workflow_patterns WHERE id = ?').get(id) as Row));
  }
  return saved;
}

// ---- briefs ---------------------------------------------------------------

function buildContent(submitted: SubmittedBrief | null, materials: ProjectMaterials, emptyReason: string | null): RevisionBriefContent {
  return {
    groups: submitted?.groups ?? [], requestedRevisions: submitted?.requestedRevisions ?? [], checklist: submitted?.checklist ?? [], costs: submitted?.costs ?? [],
    openConflicts: materials.conflicts.filter(item => item.status === 'open').map(item => ({ conflictId: item.id, summary: item.summary, commentIds: item.commentIds })),
    openDecisions: materials.decisions.filter(item => item.status === 'open').map(item => ({ decisionId: item.id, question: item.question })),
    approvedDecisions: materials.decisions.filter(item => item.status === 'decided').map(item => ({ decisionId: item.id, question: item.question, decision: item.decision ?? '', decidedBy: item.decidedBy ?? '' })),
    resolvedConflicts: materials.conflicts.filter(item => item.status === 'resolved').map(item => ({ conflictId: item.id, summary: item.summary, resolution: item.resolution ?? '', resolvedBy: item.resolvedBy ?? '' })),
    emptyReason,
  };
}

function mapFinding(row: Row): ReviewFinding {
  return { id: String(row.id), briefId: String(row.brief_id), severity: row.severity as ReviewFinding['severity'], foundBy: row.found_by as ReviewFinding['foundBy'], problem: String(row.problem), evidence: String(row.evidence), responsible: String(row.responsible), createdAt: String(row.created_at) };
}

function mapBrief(row: Row): RevisionBrief {
  return {
    id: String(row.id), projectId: String(row.project_id), runId: String(row.run_id), instructionVersionId: text(row, 'instruction_version_id'), attempt: Number(row.attempt),
    content: JSON.parse(String(row.content_json)) as RevisionBriefContent, outputStatus: row.output_status as OutputStatus,
    findings: (db().prepare('SELECT * FROM review_findings WHERE brief_id = ? ORDER BY created_at, rowid').all(String(row.id)) as Row[]).map(mapFinding),
    createdAt: String(row.created_at),
  };
}

export function listBriefs(workspaceId: string, projectId: string): RevisionBrief[] {
  return (db().prepare(`SELECT * FROM revision_briefs WHERE workspace_id = ? AND project_id = ? AND ${NOT_ARCHIVED} ORDER BY created_at DESC, rowid DESC LIMIT 20`).all(workspaceId, projectId) as Row[]).map(mapBrief);
}

export function briefsForRun(workspaceId: string, runId: string): RevisionBrief[] {
  return (db().prepare('SELECT * FROM revision_briefs WHERE workspace_id = ? AND run_id = ? ORDER BY attempt').all(workspaceId, runId) as Row[]).map(mapBrief);
}

function insertFindings(workspaceId: string, projectId: string, briefId: string, foundBy: 'check' | 'review_agent', findings: StagedFinding[], at: string): void {
  for (const finding of findings) {
    db().prepare('INSERT INTO review_findings(id, workspace_id, project_id, brief_id, severity, found_by, problem, evidence, responsible, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(`finding_${randomUUID()}`, workspaceId, projectId, briefId, finding.severity, foundBy, finding.problem, finding.evidence, 'workflow_agent', at);
  }
}

const currentComments = (materials: ProjectMaterials) => materials.comments.filter(comment => comment.campaignLabel === null);

// ---- running --------------------------------------------------------------

export interface RunOptions {
  client: AgentModelClient;
  budget?: LoopBudget;
  clock?: () => string;
}

interface Attempt { brief: SubmittedBrief | null; conflicts: StagedConflict[]; patterns: StagedPattern[]; stopReason: string }

async function consolidationAttempt(workspaceId: string, projectId: string, runId: string, configuration: CourseConfiguration, instruction: string, previousFindings: StagedFinding[], options: RunOptions): Promise<Attempt> {
  const materials = listMaterials(workspaceId, projectId);
  const conflicts: StagedConflict[] = [];
  const patterns: StagedPattern[] = [];
  const result: { brief: SubmittedBrief | null } = { brief: null };
  const single = configuration === 'single';
  const data = {
    instruction,
    thisCampaignComments: commentView(currentComments(materials)),
    ...(single ? { feedbackHistory: commentView(materials.comments.filter(comment => comment.campaignLabel !== null)) } : {}),
    openConflicts: materials.conflicts.filter(item => item.status === 'open').map(item => ({ id: item.id, summary: item.summary, commentIds: item.commentIds })),
    resolvedConflicts: materials.conflicts.filter(item => item.status === 'resolved').map(item => ({ id: item.id, summary: item.summary, commentIds: item.commentIds, resolution: item.resolution, resolvedBy: 'a person' })),
    decisions: materials.decisions.map(item => ({ id: item.id, question: item.question, status: item.status, decision: item.decision })),
    sources: sourceView(materials),
    ...(previousFindings.length ? { reviewFindingsToFix: previousFindings } : {}),
  };
  const loop = await runAgentLoop({
    client: instrumented(options.client, { workspaceId, projectId, runId, agent: single ? 'single_agent' : 'workflow_agent' }),
    system: single ? SINGLE_AGENT_PROMPT : WORKFLOW_CONSOLIDATION_PROMPT,
    task: single ? 'Do the whole job: look for repeated steps in the history, then write the revision brief for this campaign.' : 'Write the revision brief for this campaign\'s invitation feedback.',
    data,
    tools: [...(single ? [proposePatternTool(patterns)] : []), raiseConflictTool(conflicts, materials.comments, materials.conflicts), submitBriefTool(result)],
    finishTool: 'submitRevisionBrief',
    budget: options.budget ?? DEFAULT_BUDGET,
  });
  return { brief: result.brief, conflicts, patterns, stopReason: loop.stopReason };
}

/** The Review agent's findings, and whether it finished: a review that stops without `finishReview` has not cleared the brief. */
async function review(workspaceId: string, projectId: string, runId: string, content: RevisionBriefContent, checks: StagedFinding[], options: RunOptions): Promise<{ findings: StagedFinding[]; stopReason: string }> {
  const materials = listMaterials(workspaceId, projectId);
  const staged: StagedFinding[] = [];
  const loop = await runAgentLoop({
    client: instrumented(options.client, { workspaceId, projectId, runId, agent: 'review_agent' }),
    system: REVIEW_PROMPT,
    task: 'Review this revision brief.',
    data: { brief: content, thisCampaignComments: commentView(currentComments(materials)), conflicts: materials.conflicts, decisions: materials.decisions, automatedChecks: checks },
    tools: [addFindingTool(staged), finishReviewTool],
    finishTool: 'finishReview',
    budget: options.budget ?? DEFAULT_BUDGET,
  });
  return { findings: staged, stopReason: loop.stopReason };
}

/**
 * Record the review and, in the same transaction, re-check the instruction: a person may have revoked or
 * disabled it while Review ran. A brief written under an instruction that no longer runs is set aside, not applied.
 */
function commitReview(workspaceId: string, projectId: string, briefId: string, instructionVersionId: string | null, findings: StagedFinding[], at: string): string | null {
  return withTransaction(() => {
    insertFindings(workspaceId, projectId, briefId, 'review_agent', findings, at);
    if (!instructionVersionId) return null;
    try { authorizeExecution(workspaceId, instructionVersionId, projectId); return null; }
    catch (error) {
      if (!(error instanceof InstructionError)) throw error;
      setStatus(briefId, 'superseded', at);
      return error.message;
    }
  });
}

/** Commit one attempt atomically: re-check authorization, save agent-raised conflicts, the brief, and the automated check findings. */
function commitAttempt(workspaceId: string, projectId: string, runId: string, instructionVersionId: string | null, attempt: number, staged: Attempt, at: string): { briefId: string; content: RevisionBriefContent; checks: StagedFinding[] } {
  return withTransaction(() => {
    if (instructionVersionId) authorizeExecution(workspaceId, instructionVersionId, projectId);
    // Re-read inside the transaction: a person may have raised or resolved a conflict on these comments meanwhile.
    const existing = listMaterials(workspaceId, projectId).conflicts;
    for (const conflict of staged.conflicts) {
      if (existing.some(item => conflict.commentIds.every(id => item.commentIds.includes(id)))) continue;
      raiseConflict(workspaceId, { projectId, commentIds: conflict.commentIds, summary: conflict.summary, raisedBy: 'workflow_agent' }, at);
    }
    const materials = listMaterials(workspaceId, projectId);
    const content = buildContent(staged.brief, materials, null);
    db().prepare(`UPDATE revision_briefs SET output_status = 'superseded', updated_at = ? WHERE run_id = ? AND output_status = 'in_review'`).run(at, runId);
    const briefId = `brief_${randomUUID()}`;
    db().prepare(`INSERT INTO revision_briefs(id, workspace_id, project_id, run_id, instruction_version_id, attempt, content_json, output_status, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, 'in_review', ?, ?)`)
      .run(briefId, workspaceId, projectId, runId, instructionVersionId, attempt, JSON.stringify(content), at, at);
    const checks = checkBrief(content, materials);
    insertFindings(workspaceId, projectId, briefId, 'check', checks, at);
    return { briefId, content, checks };
  });
}

function setStatus(briefId: string, status: OutputStatus, at: string): void {
  db().prepare('UPDATE revision_briefs SET output_status = ?, updated_at = ? WHERE id = ?').run(status, at, briefId);
}

async function runConsolidation(workspaceId: string, run: CourseRun, options: RunOptions): Promise<string> {
  const clock = options.clock ?? now;
  const instructionVersionId = run.instructionVersionId;
  let instruction = DEFAULT_INSTRUCTION;
  if (run.configuration === 'full') {
    if (!instructionVersionId) throw new CourseRunError('A full consolidation needs an approved instruction.');
    instruction = authorizeExecution(workspaceId, instructionVersionId, run.projectId).text;
  }
  const materials = listMaterials(workspaceId, run.projectId);
  if (!currentComments(materials).length) {
    const at = clock();
    const briefId = `brief_${randomUUID()}`;
    db().prepare(`INSERT INTO revision_briefs(id, workspace_id, project_id, run_id, instruction_version_id, attempt, content_json, output_status, created_at, updated_at) VALUES(?, ?, ?, ?, ?, 1, ?, 'PASSED', ?, ?)`)
      .run(briefId, workspaceId, run.projectId, run.id, instructionVersionId, JSON.stringify(buildContent(null, materials, 'No feedback exists for this campaign yet.')), at, at);
    return 'No feedback exists for this campaign yet; the revision brief is empty.';
  }

  let previous: StagedFinding[] = [];
  for (let attempt = 1; attempt <= MAX_CORRECTIONS + 1; attempt += 1) {
    const staged = await consolidationAttempt(workspaceId, run.projectId, run.id, run.configuration, instruction, previous, options);
    if (!staged.brief) throw new CourseRunError(`The agent did not submit a revision brief (${staged.stopReason}).`);
    let committed: ReturnType<typeof commitAttempt>;
    try {
      committed = commitAttempt(workspaceId, run.projectId, run.id, instructionVersionId, attempt, staged, clock());
    } catch (error) {
      if (error instanceof InstructionError) throw new CourseRunError(`Stale result, not applied: ${error.message} Staged output: ${JSON.stringify(staged.brief).slice(0, 4_000)}`);
      throw error;
    }
    if (run.configuration === 'single' && attempt === 1) commitPatterns(workspaceId, run.projectId, run.id, staged.patterns, listMaterials(workspaceId, run.projectId).comments, clock());
    if (run.configuration === 'single') {
      const blocking = committed.checks.some(item => item.severity === 'blocking');
      setStatus(committed.briefId, blocking ? 'needs_human_review' : 'PASSED', clock());
      return `Single agent wrote the brief; ${committed.checks.length} automated finding(s), no Review agent in this configuration.`;
    }
    const reviewed = await review(workspaceId, run.projectId, run.id, committed.content, committed.checks, options);
    const stale = commitReview(workspaceId, run.projectId, committed.briefId, instructionVersionId, reviewed.findings, clock());
    if (stale) throw new CourseRunError(`Stale result, not applied: ${stale} The brief written under it was set aside.`);
    const all = [...committed.checks, ...reviewed.findings];
    if (!all.some(item => item.severity === 'blocking')) {
      // The automated checks alone do not pass a brief: the Review agent has to finish its review.
      if (reviewed.stopReason !== 'finished') {
        const at = clock();
        insertFindings(workspaceId, run.projectId, committed.briefId, 'check', [{ severity: 'blocking', problem: 'The Review agent did not complete its review, so only the automated checks ran.', evidence: `The review stopped without finishReview (${reviewed.stopReason}).` }], at);
        setStatus(committed.briefId, 'needs_human_review', at);
        return 'The Review agent did not complete its review; a person needs to review the brief.';
      }
      setStatus(committed.briefId, 'PASSED', clock());
      return `PASSED after ${attempt - 1} correction(s).`;
    }
    if (attempt === MAX_CORRECTIONS + 1) {
      setStatus(committed.briefId, 'needs_human_review', clock());
      return `Blocking findings remain after ${MAX_CORRECTIONS} corrections; a person needs to review it.`;
    }
    previous = all.filter(item => item.severity === 'blocking');
  }
  return 'Unreachable.';
}

async function runAnalysis(workspaceId: string, run: CourseRun, options: RunOptions): Promise<string> {
  const materials = listMaterials(workspaceId, run.projectId);
  const staged: StagedPattern[] = [];
  await runAgentLoop({
    client: instrumented(options.client, { workspaceId, projectId: run.projectId, runId: run.id, agent: 'workflow_agent' }),
    system: WORKFLOW_ANALYSIS_PROMPT,
    task: 'Find repeated steps in this team\'s feedback history.',
    data: { comments: commentView(materials.comments), sources: materials.sources.map(source => ({ id: source.id, kind: source.kind, title: source.title, campaign: source.campaignLabel ?? 'this campaign' })) },
    tools: [proposePatternTool(staged), finishAnalysisTool],
    finishTool: 'finishAnalysis',
    budget: options.budget ?? DEFAULT_BUDGET,
  });
  const saved = withTransaction(() => commitPatterns(workspaceId, run.projectId, run.id, staged, materials.comments, (options.clock ?? now)()));
  const proposable = saved.filter(item => item.status === 'proposable').length;
  return saved.length ? `${saved.length} pattern(s) found; ${proposable} with enough evidence to approve.` : 'No repeated step found in the history.';
}

/** Run one claimed run to its end state. Never throws: failures are recorded on the run. */
export async function processRun(workspaceId: string, runId: string, options: RunOptions): Promise<CourseRun> {
  const run = readRun(workspaceId, runId);
  try {
    const detail = run.kind === 'analyze' ? await runAnalysis(workspaceId, run, options) : await runConsolidation(workspaceId, run, options);
    finishRun(runId, 'done', detail);
  } catch (error) {
    finishRun(runId, 'failed', error instanceof Error ? error.message : 'The run failed.');
  }
  return readRun(workspaceId, runId);
}
