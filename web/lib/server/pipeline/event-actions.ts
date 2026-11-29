import type { WorkspaceAgentRole } from '../../contracts/agent-workspace';
import type { EventActionId } from '../../contracts/event-actions';
import { listDiscoveredEvents } from '../discovery/store';
import { createRun, readProjectState, readWorkspaceSnapshot, WorkspaceNotFound } from '../workspace/repository';

// One event, one job: each action starts a run whose first task goes straight to
// the agent that does that job. The role and instructions are fixed here, never
// taken from the browser. The run joins the active project only when the
// project's current stage allows that agent; otherwise it runs for the
// workspace, since opportunities are shared across projects.

const ROLES: Record<EventActionId, WorkspaceAgentRole> = { verify: 'web_scout', qualify: 'qualifier', contacts: 'prospector', outreach: 'partnerships' };

function objective(action: EventActionId, title: string, opportunityId: string, url: string | null): string {
  const page = url ? ` starting from ${url}` : '';
  switch (action) {
    case 'verify': return `Re-check "${title}" (opportunity ${opportunityId}) from its own pages only${page}: fetch the page, run extractEvent and upsertDiscoveredEvent so the saved fields match what the page says now. Do not search for other events. Report what changed and what is still unverified.`;
    case 'qualify': return `Score fit for "${title}" (opportunity ${opportunityId}) with scoreFit, then save the qualification with saveQualification: the action, the state and plain reasons. Keep unknown costs unknown and do not predict results.`;
    case 'contacts': return `Find sponsorship contacts for "${title}" (opportunity ${opportunityId})${page}: role inboxes on the organizer's own site first, each saved with its source page and consent basis. Save at most three. Do not draft or send anything.`;
    case 'outreach': return `Draft a short, private sponsorship inquiry for "${title}" (opportunity ${opportunityId}) to the best saved contact for it, and request approval. Keep prices and availability unconfirmed. If no contact is saved for it, report that as the blocker.`;
  }
}

export function startEventAction(workspaceId: string, input: { action: EventActionId; opportunityId: string; projectId?: string | null; idempotencyKey?: string }) {
  const opportunity = readWorkspaceSnapshot(workspaceId).opportunities.find(item => item.id === input.opportunityId);
  if (!opportunity) throw new WorkspaceNotFound('Opportunity was not found in this workspace.');
  if (opportunity.action === 'host') throw new TypeError('These actions are for events you would sponsor or attend, not your own event.');
  const role = ROLES[input.action];
  const discoveredId = opportunity.evidenceIds.find(item => item.startsWith('discovered:'))?.slice('discovered:'.length);
  const url = discoveredId ? listDiscoveredEvents(workspaceId).find(item => item.id === discoveredId)?.url ?? null
    : opportunity.evidenceIds.find(item => /^https:\/\//.test(item)) ?? null;
  let projectId: string | null = null;
  if (input.projectId) {
    const state = readProjectState(workspaceId, input.projectId);
    const stage = state.playbook.stages.find(item => item.id === state.project.stage);
    if (state.project.status === 'active' && stage?.allowedRoles.includes(role)) projectId = input.projectId;
  }
  return createRun(workspaceId, {
    opportunityId: opportunity.id, initialRole: role, projectId, idempotencyKey: input.idempotencyKey,
    objective: objective(input.action, opportunity.title, opportunity.id, url),
  });
}
