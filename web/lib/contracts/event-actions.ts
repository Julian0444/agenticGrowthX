/** Work a user can start on one specific event from its detail panel. The server picks the agent and its instructions. */
export type EventActionId = 'verify' | 'qualify' | 'contacts' | 'outreach' | 'invitees' | 'invitations' | 'promote';

/** found: events you would sponsor or attend; host: your own event; both: either. */
export type EventActionScope = 'found' | 'host' | 'both';

export const EVENT_ACTIONS: ReadonlyArray<{ id: EventActionId; label: string; detail: string; scope: EventActionScope }> = [
  { id: 'verify', label: 'Check the facts', detail: 'Web Scout re-reads the event\'s own pages and records what they say now.', scope: 'found' },
  { id: 'qualify', label: 'Score fit', detail: 'Qualifier computes fit against your brief and budget, and says why.', scope: 'found' },
  { id: 'contacts', label: 'Find sponsor contacts', detail: 'Prospector finds the organizer\'s sponsorship contacts on their own site.', scope: 'found' },
  { id: 'outreach', label: 'Draft sponsor email', detail: 'Partnerships drafts an email to the organizer\'s saved contact. It waits in Approvals.', scope: 'found' },
  { id: 'invitees', label: 'Find invitees', detail: 'Prospector finds communities, groups and newsletters whose audience fits, with the contact each publishes.', scope: 'both' },
  { id: 'invitations', label: 'Draft invitations', detail: 'Partnerships writes an invitation to each saved invitee. Each one waits in Approvals.', scope: 'both' },
  { id: 'promote', label: 'Plan promotion', detail: 'Campaign Launcher plans the posts and writes the copy. Each post waits in Approvals; nothing is posted.', scope: 'both' },
];

export const actionsFor = (action: string): ReadonlyArray<(typeof EVENT_ACTIONS)[number]> =>
  EVENT_ACTIONS.filter(item => item.scope === 'both' || (item.scope === 'host') === (action === 'host'));

/** The agent each action starts. */
export const ACTION_ROLE: Record<EventActionId, 'web_scout' | 'qualifier' | 'prospector' | 'partnerships' | 'campaign'> = {
  verify: 'web_scout', qualify: 'qualifier', contacts: 'prospector', outreach: 'partnerships', invitees: 'prospector', invitations: 'partnerships', promote: 'campaign',
};

export const isEventAction = (value: unknown): value is EventActionId => EVENT_ACTIONS.some(item => item.id === value);

/** The heading over an event's detail: what the event is to the company, and whether its draft exists yet. */
export function eventKindLabel(action: string, hasDraft: boolean): string {
  if (action === 'host') return hasDraft ? 'Event draft' : 'Your event · no draft yet';
  if (action === 'sponsor') return 'Sponsorship opportunity';
  if (action === 'speak') return 'Speaking opportunity';
  if (action === 'attend') return 'Event to attend';
  return 'Event to research';
}
