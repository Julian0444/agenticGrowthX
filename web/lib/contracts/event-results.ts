/** Everything the team has produced for one event, for its detail panel. */
export interface EventResults {
  contacts: Array<{ id: string; organization: string; name: string | null; kind: string; consentBasis: string; address: string | null; suppressed: boolean; sourceUrl: string }>;
  approvals: Array<{ id: string; kind: 'send_email' | 'publish_event' | 'post_social'; status: string; summary: string; recipient: string | null; channel: string | null; scheduledFor: string | null }>;
  campaigns: Array<{ id: string; name: string; eventDate: string; eventLocation: string | null; slots: Array<{ slotKey: string; channel: string; scheduledFor: string | null; status: string }> }>;
}
