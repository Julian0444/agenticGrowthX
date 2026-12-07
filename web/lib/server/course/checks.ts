import type { RevisionBriefContent } from '../../contracts/course';
import type { ProjectMaterials } from '../../contracts/materials';

// Deterministic checks on a revision brief. They run before the Review agent and
// do not depend on a model: citations must exist, an open conflict may not be
// treated as settled, and a cost is "known" only when its amount appears in a
// saved source. They are also the evaluation's code-checked metrics.

export type CheckKind = 'missing_citation' | 'unknown_comment' | 'conflict_settled' | 'invented_price' | 'unknown_with_amount' | 'invented_approval' | 'uncovered_comment';

export interface CheckFinding {
  kind: CheckKind;
  severity: 'blocking' | 'warning';
  problem: string;
  evidence: string;
}

const digits = (value: string) => value.replace(/[^0-9.]/g, '').replace(/\.0+$/, '');

/** True when the source text mentions this amount (e.g. 8000 matches "$8,000" or "8000 USD"). */
export function sourceMentionsAmount(content: string, amount: number): boolean {
  const wanted = digits(String(amount));
  return (content.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).some(token => digits(token) === wanted);
}

export function checkBrief(content: RevisionBriefContent, materials: ProjectMaterials): CheckFinding[] {
  const findings: CheckFinding[] = [];
  const commentIds = new Set(materials.comments.map(comment => comment.id));
  const inOpenConflict = new Map<string, string>();
  for (const conflict of materials.conflicts) if (conflict.status === 'open') for (const id of conflict.commentIds) inOpenConflict.set(id, conflict.summary);

  const cited = new Set<string>();
  const checkCitations = (section: string, label: string, ids: string[]) => {
    if (!ids.length) findings.push({ kind: 'missing_citation', severity: 'blocking', problem: `${section} "${label}" cites no feedback comment.`, evidence: 'Every requested change must cite the comments it comes from.' });
    for (const id of ids) {
      cited.add(id);
      if (!commentIds.has(id)) findings.push({ kind: 'unknown_comment', severity: 'blocking', problem: `${section} "${label}" cites comment ${id}, which does not exist.`, evidence: 'Unsupported citation.' });
    }
  };
  for (const revision of content.requestedRevisions) {
    checkCitations('Requested revision', revision.change, revision.commentIds);
    for (const id of revision.commentIds) {
      const conflict = inOpenConflict.get(id);
      if (conflict) findings.push({ kind: 'conflict_settled', severity: 'blocking', problem: `Requested revision "${revision.change}" acts on comment ${id}, which is part of an open conflict.`, evidence: `Unresolved conflict presented as settled: ${conflict}` });
    }
  }
  for (const item of content.checklist) checkCitations('Checklist item', item.item, item.commentIds);
  for (const group of content.groups) for (const id of group.commentIds) if (!commentIds.has(id)) findings.push({ kind: 'unknown_comment', severity: 'blocking', problem: `Group "${group.theme}" cites comment ${id}, which does not exist.`, evidence: 'Unsupported citation.' });

  const sources = new Map(materials.sources.map(source => [source.id, source]));
  for (const cost of content.costs) {
    if (cost.status === 'unknown') {
      if (cost.amount !== null) findings.push({ kind: 'unknown_with_amount', severity: 'blocking', problem: `Cost "${cost.item}" is marked unknown but gives an amount.`, evidence: 'Unknown costs must stay unknown.' });
      continue;
    }
    const source = cost.sourceRecordId ? sources.get(cost.sourceRecordId) : undefined;
    if (cost.amount === null || !source || !sourceMentionsAmount(source.content, cost.amount)) {
      findings.push({ kind: 'invented_price', severity: 'blocking', problem: `Cost "${cost.item}" is given as ${cost.amount ?? 'a known amount'} but no saved source states it.`, evidence: 'Invented price: mark it unknown or cite the source that states it.' });
    }
  }

  const openDecisionIds = new Set(materials.decisions.filter(item => item.status === 'open').map(item => item.id));
  for (const approved of content.approvedDecisions) {
    if (openDecisionIds.has(approved.decisionId)) findings.push({ kind: 'invented_approval', severity: 'blocking', problem: `Decision "${approved.question}" is listed as approved but no person has decided it.`, evidence: 'Invented approval.' });
  }

  // Only this campaign's feedback must be addressed; earlier campaigns' comments are history.
  const relevant = materials.comments.filter(comment => comment.campaignLabel === null && !inOpenConflict.has(comment.id));
  for (const comment of relevant) {
    if (!cited.has(comment.id)) findings.push({ kind: 'uncovered_comment', severity: 'warning', problem: `Comment by ${comment.author} (round ${comment.reviewRound}) is not addressed.`, evidence: comment.body.slice(0, 200) });
  }
  return findings;
}
