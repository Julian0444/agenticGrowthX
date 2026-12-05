import { listMaterials } from '../materials/store';
import { listBriefs } from './orchestrator';

// The handoff from the course flow to the agents that write invitations and
// outreach (Campaign Launcher and Partnerships). They read the newest revision
// brief that passed review, so the copy they draft follows the team's feedback.
// It is read-only: writers apply settled changes but cannot settle anything.
// Conflicts and decisions come from the live records, not the brief's snapshot,
// so one a person settled after the brief was written is not reported as open.

export interface RevisionBriefHandoff {
  available: boolean;
  briefId: string | null;
  writtenAt: string | null;
  /** True when feedback arrived after this brief was written. */
  newerFeedback: boolean;
  apply: Array<{ change: string; priority: 'high' | 'medium' | 'low' }>;
  checklist: string[];
  doNotDecide: string[];
  settled: string[];
  costs: Array<{ item: string; amount: number | null; currency: string | null; status: 'known' | 'unknown' }>;
  note: string;
}

const RULES = 'Apply the requested changes to the copy you draft. Do not take a side on anything under doNotDecide: leave it out of the copy or keep it neutral. Keep unknown costs unknown. You cannot approve, resolve or decide anything.';

export function revisionBriefHandoff(workspaceId: string, projectId: string): RevisionBriefHandoff {
  const brief = listBriefs(workspaceId, projectId).find(item => item.outputStatus === 'PASSED' && !item.content.emptyReason);
  const materials = listMaterials(workspaceId, projectId);
  const doNotDecide = [
    ...materials.conflicts.filter(item => item.status === 'open').map(item => `Open conflict: ${item.summary}`),
    ...materials.decisions.filter(item => item.status === 'open').map(item => `Open decision: ${item.question}`),
  ];
  const settled = [
    ...materials.conflicts.filter(item => item.status === 'resolved').map(item => `${item.summary} → ${item.resolution}`),
    ...materials.decisions.filter(item => item.status === 'decided').map(item => `${item.question} → ${item.decision}`),
  ];
  if (!brief) {
    return { available: false, briefId: null, writtenAt: null, newerFeedback: false, apply: [], checklist: [], doNotDecide, settled, costs: [], note: `No revision brief has passed review for this project yet. Draft from confirmed facts only. ${RULES}` };
  }
  const newerFeedback = materials.comments.some(item => !item.campaignLabel && item.createdAt > brief.createdAt);
  return {
    available: true,
    briefId: brief.id,
    writtenAt: brief.createdAt,
    newerFeedback,
    apply: brief.content.requestedRevisions.map(item => ({ change: item.change, priority: item.priority })),
    checklist: brief.content.checklist.map(item => item.item),
    doNotDecide,
    settled,
    costs: brief.content.costs.map(item => ({ item: item.item, amount: item.status === 'known' ? item.amount : null, currency: item.currency, status: item.status })),
    note: `${newerFeedback ? 'Feedback arrived after this brief; tell the person a new brief may be needed. ' : ''}${RULES}`,
  };
}
