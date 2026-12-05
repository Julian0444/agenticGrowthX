'use client';
import { useState } from 'react';
import type { RevisionBrief } from '@/lib/contracts/course';
import type { FeedbackComment } from '@/lib/contracts/materials';

// One revision brief, readable at a glance: the changes with who asked for
// them, what is left for people, costs, and the Review agent's verdict.

export const BRIEF_STATUS: Record<RevisionBrief['outputStatus'], string> = { in_review: 'In review', PASSED: 'Passed review', needs_human_review: 'Needs a person to review', superseded: 'Superseded' };

function authors(ids: string[], comments: FeedbackComment[]): string {
  const names = ids.map(id => comments.find(item => item.id === id)?.author).filter((name): name is string => Boolean(name));
  const unique = [...new Set(names)];
  if (!unique.length) return `${ids.length} comment${ids.length === 1 ? '' : 's'}`;
  const merged = ids.length > 1 ? `, ${ids.length} comments merged` : '';
  return `${unique.join(', ')}${merged}`;
}

export function briefText(brief: RevisionBrief, comments: FeedbackComment[]): string {
  const lines = ['Revision brief', ''];
  brief.content.requestedRevisions.forEach((item, index) => lines.push(`${index + 1}. ${item.change} (${item.priority}; from ${authors(item.commentIds, comments)})`));
  if (brief.content.openConflicts.length) lines.push('', 'Left for the team:', ...brief.content.openConflicts.map(item => `- ${item.summary}`));
  if (brief.content.openDecisions.length) lines.push('', 'Open decisions:', ...brief.content.openDecisions.map(item => `- ${item.question}`));
  if (brief.content.approvedDecisions.length) lines.push('', 'Decided:', ...brief.content.approvedDecisions.map(item => `- ${item.question}: ${item.decision} (${item.decidedBy})`));
  if (brief.content.costs.length) lines.push('', 'Costs:', ...brief.content.costs.map(cost => `- ${cost.item}: ${cost.status === 'known' && cost.amount !== null ? `${cost.amount} ${cost.currency ?? ''}`.trim() : 'unknown'}`));
  return lines.join('\n');
}

export function BriefView({ brief, comments, copyable = false }: { brief: RevisionBrief; comments: FeedbackComment[]; copyable?: boolean }) {
  const [copied, setCopied] = useState(false);
  const { content } = brief;
  const copy = async () => {
    try { await navigator.clipboard.writeText(briefText(brief, comments)); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { setCopied(false); }
  };
  return <div className="tg-brief" data-status={brief.outputStatus}>
    <p className="tg-brief-verdict"><b>{brief.outputStatus === 'PASSED' ? 'Checked by the Review agent: passed' : BRIEF_STATUS[brief.outputStatus]}</b><span>attempt {brief.attempt}{brief.attempt > 1 ? ', after the Review agent sent it back' : ''}</span></p>
    {content.emptyReason && <p>{content.emptyReason}</p>}
    {content.requestedRevisions.length > 0 && <ol>{content.requestedRevisions.map((item, index) => <li key={index}>{item.change} <span>{item.priority} · from {authors(item.commentIds, comments)}</span></li>)}</ol>}
    {content.openConflicts.length > 0 && <p><b>Left for the team:</b> {content.openConflicts.map(item => item.summary).join('; ')}</p>}
    {content.openDecisions.length > 0 && <p><b>Open decisions:</b> {content.openDecisions.map(item => item.question).join('; ')}</p>}
    {content.approvedDecisions.length > 0 && <p><b>Decided:</b> {content.approvedDecisions.map(item => `${item.question}: ${item.decision}`).join('; ')}</p>}
    {content.costs.length > 0 && <p><b>Costs:</b> {content.costs.map(cost => `${cost.item}: ${cost.status === 'known' && cost.amount !== null ? `${cost.amount} ${cost.currency ?? ''}`.trim() : 'unknown'}`).join('; ')}</p>}
    {brief.findings.length > 0 && <details><summary>{brief.findings.length} review finding{brief.findings.length === 1 ? '' : 's'}</summary><ul>{brief.findings.map(finding => <li key={finding.id}>[{finding.severity}, {finding.foundBy === 'check' ? 'automated check' : 'Review agent'}] {finding.problem}</li>)}</ul></details>}
    {copyable && <button type="button" className="tg-secondary" onClick={() => void copy()}>{copied ? 'Copied' : 'Copy brief'}</button>}
  </div>;
}
