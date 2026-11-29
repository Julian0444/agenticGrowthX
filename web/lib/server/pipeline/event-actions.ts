import type { WorkspaceAgentRole } from '../../contracts/agent-workspace';
import { EVENT_ACTIONS, type EventActionId } from '../../contracts/event-actions';
import { listDiscoveredEvents } from '../discovery/store';
import { createRun, readProjectState, readWorkspaceSnapshot, WorkspaceNotFound } from '../workspace/repository';

// One event, one job: each action starts a run whose first task goes straight to
// the agent that does that job. The role and instructions are fixed here, never
// taken from the browser. The run joins the active project only when the
// project's current stage allows that agent; otherwise it runs for the
// workspace, since opportunities are shared across projects.

const ROLES: Record<EventActionId, WorkspaceAgentRole> = { verify: 'web_scout', qualify: 'qualifier', contacts: 'prospector', outreach: 'partnerships', invitees: 'prospector', invitations: 'partnerships', promote: 'campaign' };

function objective(action: EventActionId, title: string, opportunityId: string, url: string | null): string {
  const page = url ? ` starting from ${url}` : '';
  switch (action) {
    case 'verify': return `Re-check "${title}" (opportunity ${opportunityId}) from its own pages only${page}: fetch the page, run extractEvent and upsertDiscoveredEvent so the saved fields match what the page says now. Do not search for other events. Report what changed and what is still unverified.`;
    case 'qualify': return `Score fit for "${title}" (opportunity ${opportunityId}) with scoreFit, then save the qualification with saveQualification: the action, the state and plain reasons. Keep unknown costs unknown and do not predict results.`;
    case 'contacts': return `Find sponsorship contacts for "${title}" (opportunity ${opportunityId})${page}: role inboxes on the organizer's own site first. Save each address with saveContact as soon as findOrgContacts returns it, with its source page and consent basis. Save at most three. Do not draft or send anything.`;
    case 'outreach': return `The user asked for this email. Draft a short, private sponsorship inquiry for "${title}" (opportunity ${opportunityId}) with draftOutreach and the best saved contact's contactId, so it becomes an approval request (the user's review in Approvals is the confirmation step). Keep prices and availability unconfirmed. If no contact is saved for it, report that as the blocker.`;
    case 'invitees': return `Find invitees for "${title}" (opportunity ${opportunityId}): communities, meetup groups, newsletters, university clubs and companies whose audience fits the brief and this event. Work one organization at a time: fetch its own site, run findOrgContacts, and saveContact (opportunityId ${opportunityId}) right away, a role inbox first, before moving to the next. Never collect individual attendees' addresses. Stop after three saved contacts. Do not draft or send anything.`;
    case 'invitations': return `The user asked for these invitations. Invite the saved invitees to "${title}" (opportunity ${opportunityId}): use readContacts, and for each contact saved for this event that is not the event's own organizer, call draftOutreach with that contact's contactId and a short invitation: what the event is, who it is for, the date and place only as recorded (attributed to the organizer when they come from its page), and one clear ask. Do not stage drafts without a contactId: each addressed draft becomes an approval request, and the user's review in Approvals is the confirmation step. Nothing is sent. If no invitee is saved, report that as the blocker.`;
    case 'promote': return `Plan the promotion for "${title}" (opportunity ${opportunityId}): readCampaignContext, planCampaign for this event with the channels that fit its audience, then draftAsset for each slot and requestApproval for each. Use only the date and place the context marks as confirmed. Nothing is posted.`;
  }
}

export function startEventAction(workspaceId: string, input: { action: EventActionId; opportunityId: string; projectId?: string | null; idempotencyKey?: string }) {
  const opportunity = readWorkspaceSnapshot(workspaceId).opportunities.find(item => item.id === input.opportunityId);
  if (!opportunity) throw new WorkspaceNotFound('Opportunity was not found in this workspace.');
  const spec = EVENT_ACTIONS.find(item => item.id === input.action)!;
  if (spec.scope === 'found' && opportunity.action === 'host') throw new TypeError(`${spec.label} is for events you would sponsor or attend, not your own event.`);
  if (spec.scope === 'host' && opportunity.action !== 'host') throw new TypeError(`${spec.label} is for your own event.`);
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
    opportunityId: opportunity.id, initialRole: role, projectId, idempotencyKey: input.idempotencyKey, extraInputRefs: ['request:event-action'],
    objective: objective(input.action, opportunity.title, opportunity.id, url),
  });
}
