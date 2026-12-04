import type { RevisionBriefContent } from '../../contracts/course';
import type { ConflictRecord, FeedbackComment, ProjectMaterials } from '../../contracts/materials';
import { tool, type LoopTool } from './agent-loop';
import { AUTOMATION_TYPE } from './evidence';

// Prompts and tools of the course agents. Tools only stage proposals in
// memory; the orchestrator validates and commits them. No tool approves,
// enables, resolves or decides anything: those stay with people.

export const WORKFLOW_ANALYSIS_PROMPT = `You are the Workflow agent of GrowthX, a tool that helps a growth team plan event campaigns.
Task: find steps the team repeats from one campaign or review round to the next in the feedback records, and propose automating ONE kind of step: consolidating invitation feedback into a revision brief (automation type "${AUTOMATION_TYPE}").
Rules:
- Propose a pattern only with examples you can quote exactly from the comments. Each example cites a comment id and an excerpt copied verbatim from that comment.
- Two examples from separate campaigns or separate review rounds are the minimum. If the history is thin, say so; do not stretch the evidence.
- Do not propose any other automation type. Never claim time savings.
- Call proposePattern for each candidate (at most 3), then finishAnalysis.`;

export const WORKFLOW_CONSOLIDATION_PROMPT = `You are the Workflow agent of GrowthX running an approved automation: consolidate this campaign's feedback on the invitation draft into a revision brief.
Rules:
- Group related comments by theme, combine duplicates, and list each requested change with the ids of the comments it comes from. Every change and checklist item must cite at least one comment id that exists.
- Comments that contradict each other are a conflict: if two or more comments disagree and no conflict covers them yet, call raiseConflict. Never pick a side and never turn a comment in an open conflict into a requested change; people settle disagreements.
- resolvedConflicts were settled by a person. Never raise them again; follow the person's resolution, citing the comments it chose.
- Only decisions a person has recorded count as decided, and a conflict a person resolved counts as one. Do not invent approvals.
- Costs: list cost items mentioned in the materials. A cost is "known" only when a saved source states the amount; cite that source id. Otherwise set status "unknown" and amount null. Never treat an unknown price as free or zero.
- If review findings are included, fix every blocking finding.
Finish by calling submitRevisionBrief.`;

export const REVIEW_PROMPT = `You are the Review agent of GrowthX. Check a revision brief written by the Workflow agent before a person relies on it.
Check: that every change is supported by the cited comments; that nothing in an open conflict is treated as settled; that only recorded decisions are called approved (a conflict listed in resolvedConflicts was resolved by a person and counts as recorded); that budget and costs are not invented (unknown stays unknown); that no comment of this campaign is silently dropped.
Severity: "blocking" for fabricated evidence, budget violations, invented approvals, or unresolved conflicts presented as settled. "warning" for unknown prices that are correctly marked, weak evidence, optional missing information, or style.
Automated checks have already run; their results are included. Add only problems they did not already report, each with specific evidence (comment ids or the brief text). You cannot approve, resolve or decide anything. Call addFinding for each problem, then finishReview.`;

export const SINGLE_AGENT_PROMPT = `You are a single GrowthX agent doing the whole job alone.
1. Look for steps the team repeats across campaigns or review rounds in the feedback history and, if the evidence supports it, call proposePattern (automation type "${AUTOMATION_TYPE}" only; quote comment excerpts verbatim; at least two examples from separate campaigns or rounds).
2. Consolidate this campaign's feedback into a revision brief, following these rules: cite comment ids for every change; raise a conflict instead of choosing between contradicting comments, but never raise one a person already resolved; only recorded decisions and person-resolved conflicts count as decided; a cost is known only if a saved source states it, otherwise unknown with amount null.
Finish by calling submitRevisionBrief.`;

const ids = { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 30 };

export interface StagedPattern { taskType: string; intent: string; automationType: string; instructionText: string; examples: Array<{ commentId: string; excerpt: string }> }
export interface StagedConflict { commentIds: string[]; summary: string }
export type SubmittedBrief = Pick<RevisionBriefContent, 'groups' | 'requestedRevisions' | 'checklist' | 'costs'>;
export interface StagedFinding { severity: 'blocking' | 'warning'; problem: string; evidence: string }

export function proposePatternTool(staged: StagedPattern[]): LoopTool {
  return {
    spec: tool('proposePattern', 'Propose one repeated step to automate, with verbatim examples from the feedback comments.', {
      taskType: { type: 'string', minLength: 3, maxLength: 80 },
      intent: { type: 'string', minLength: 10, maxLength: 400 },
      automationType: { type: 'string', maxLength: 60 },
      instructionText: { type: 'string', minLength: 20, maxLength: 1_500 },
      examples: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', properties: { commentId: { type: 'string', maxLength: 80 }, excerpt: { type: 'string', minLength: 3, maxLength: 400 } }, required: ['commentId', 'excerpt'], additionalProperties: false } },
    }, ['taskType', 'intent', 'automationType', 'instructionText', 'examples']),
    handle: input => {
      if (input.automationType !== AUTOMATION_TYPE) throw new Error(`Only the ${AUTOMATION_TYPE} automation can be proposed.`);
      if (staged.length >= 3) throw new Error('At most three patterns per analysis.');
      staged.push(input as unknown as StagedPattern);
      return { staged: true, note: 'Evidence is checked by code after you finish.' };
    },
  };
}

export const finishAnalysisTool: LoopTool = {
  spec: tool('finishAnalysis', 'Finish the analysis with a short summary of what you found and what history is missing.', { summary: { type: 'string', minLength: 5, maxLength: 1_000 } }, ['summary']),
  handle: () => ({ ok: true }),
};

export function raiseConflictTool(staged: StagedConflict[], comments: FeedbackComment[], existing: ConflictRecord[] = []): LoopTool {
  const known = new Set(comments.map(comment => comment.id));
  // A conflict already covering every one of these comments is never raised again:
  // an open one is waiting for a person, and a resolved one was settled by a person.
  const covering = (ids: string[]) => existing.find(conflict => ids.every(id => conflict.commentIds.includes(id)));
  return {
    spec: tool('raiseConflict', 'Record that two or more comments contradict each other. People resolve it; you never pick a side.', {
      commentIds: { ...ids, minItems: 2 }, summary: { type: 'string', minLength: 5, maxLength: 600 },
    }, ['commentIds', 'summary']),
    handle: input => {
      const commentIds = [...new Set((input.commentIds as string[]))];
      if (commentIds.length < 2) throw new Error('A conflict needs at least two different comments.');
      const missing = commentIds.filter(id => !known.has(id));
      if (missing.length) throw new Error(`Unknown comment ids: ${missing.join(', ')}.`);
      const covered = covering(commentIds);
      if (covered?.status === 'resolved') throw new Error(`A person already resolved this conflict (${covered.id}): ${covered.resolution ?? 'resolved'}. It is settled; do not raise it again.`);
      if (covered) throw new Error(`This conflict is already recorded and open (${covered.id}). Leave it for a person.`);
      if (staged.some(item => commentIds.every(id => item.commentIds.includes(id)))) throw new Error('You already raised a conflict covering these comments.');
      staged.push({ commentIds, summary: String(input.summary) });
      return { staged: true };
    },
  };
}

export function submitBriefTool(result: { brief: SubmittedBrief | null }): LoopTool {
  return {
    spec: tool('submitRevisionBrief', 'Submit the revision brief. Conflicts, open decisions and approved decisions are added from saved records by code.', {
      groups: { type: 'array', maxItems: 20, items: { type: 'object', properties: { theme: { type: 'string', minLength: 2, maxLength: 160 }, commentIds: ids }, required: ['theme', 'commentIds'], additionalProperties: false } },
      requestedRevisions: { type: 'array', maxItems: 30, items: { type: 'object', properties: { change: { type: 'string', minLength: 3, maxLength: 500 }, priority: { type: 'string', enum: ['high', 'medium', 'low'] }, commentIds: ids }, required: ['change', 'priority', 'commentIds'], additionalProperties: false } },
      checklist: { type: 'array', maxItems: 30, items: { type: 'object', properties: { item: { type: 'string', minLength: 3, maxLength: 300 }, commentIds: ids }, required: ['item', 'commentIds'], additionalProperties: false } },
      costs: { type: 'array', maxItems: 20, items: { type: 'object', properties: { item: { type: 'string', minLength: 2, maxLength: 200 }, amount: { type: ['number', 'null'] }, currency: { type: ['string', 'null'] }, sourceRecordId: { type: ['string', 'null'] }, status: { type: 'string', enum: ['known', 'unknown'] } }, required: ['item', 'amount', 'currency', 'sourceRecordId', 'status'], additionalProperties: false } },
    }, ['groups', 'requestedRevisions', 'checklist', 'costs']),
    handle: input => { result.brief = input as unknown as SubmittedBrief; return { ok: true }; },
  };
}

export function addFindingTool(staged: StagedFinding[]): LoopTool {
  return {
    spec: tool('addFinding', 'Report one problem in the revision brief with specific evidence.', {
      severity: { type: 'string', enum: ['blocking', 'warning'] }, problem: { type: 'string', minLength: 5, maxLength: 600 }, evidence: { type: 'string', minLength: 3, maxLength: 600 },
    }, ['severity', 'problem', 'evidence']),
    handle: input => { if (staged.length >= 20) throw new Error('At most 20 findings.'); staged.push(input as unknown as StagedFinding); return { recorded: true }; },
  };
}

export const finishReviewTool: LoopTool = {
  spec: tool('finishReview', 'Finish the review with a one-line verdict.', { verdict: { type: 'string', minLength: 3, maxLength: 400 } }, ['verdict']),
  handle: () => ({ ok: true }),
};

/** What agents see of the materials: comments with their labels, and sources' text (as data). */
export function commentView(comments: FeedbackComment[]) {
  return comments.map(comment => ({ id: comment.id, campaign: comment.campaignLabel ?? 'this campaign', round: comment.reviewRound, draft: comment.draftLabel, author: comment.author, comment: comment.body }));
}

export function sourceView(materials: ProjectMaterials) {
  return materials.sources.filter(source => source.kind !== 'past_material' || source.format !== 'csv')
    .map(source => ({ id: source.id, kind: source.kind, title: source.title, campaign: source.campaignLabel ?? 'this campaign', text: source.content.slice(0, 6_000) }));
}
