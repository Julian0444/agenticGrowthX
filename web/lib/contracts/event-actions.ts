/** Work a user can start on one specific event from its detail panel. The server picks the agent and its instructions. */
export type EventActionId = 'verify' | 'qualify' | 'contacts' | 'outreach';

export const EVENT_ACTIONS: ReadonlyArray<{ id: EventActionId; label: string; detail: string }> = [
  { id: 'verify', label: 'Check the facts', detail: 'Web Scout re-reads the event\'s own pages and records what they say now.' },
  { id: 'qualify', label: 'Score fit', detail: 'Qualifier computes fit against your brief and budget, and says why.' },
  { id: 'contacts', label: 'Find contacts', detail: 'Prospector finds the organizer\'s sponsorship contacts on their own site.' },
  { id: 'outreach', label: 'Draft outreach', detail: 'Partnerships drafts an email to a saved contact. It waits in Approvals.' },
];

export const isEventAction = (value: unknown): value is EventActionId => EVENT_ACTIONS.some(item => item.id === value);
