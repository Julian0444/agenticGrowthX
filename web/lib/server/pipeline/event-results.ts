import type { EventResults } from '../../contracts/event-results';
import { listApprovals } from '../approvals/store';
import { listCampaigns } from '../campaigns/store';
import { listContacts } from '../outreach/store';

/** Contacts saved for the event, the emails and posts drafted for it (with their approval state), and its campaigns. */
export function readEventResults(workspaceId: string, opportunityId: string): EventResults {
  return {
    contacts: listContacts(workspaceId, { opportunityId }).map(contact => {
      const email = contact.channels.find(channel => channel.channel === 'email');
      return { id: contact.id, organization: contact.organization, name: contact.name, kind: contact.kind, consentBasis: contact.consentBasis, address: email?.address ?? null, suppressed: email?.suppressed ?? false, sourceUrl: contact.sourceUrl };
    }),
    approvals: listApprovals(workspaceId).filter(item => item.opportunityId === opportunityId && item.status !== 'superseded').map(item => ({
      id: item.id, kind: item.kind, status: item.status, summary: item.summary, recipient: item.recipient, channel: item.channel, scheduledFor: item.scheduledFor,
    })),
    campaigns: listCampaigns(workspaceId, { opportunityId }).map(campaign => ({
      id: campaign.id, name: campaign.name, eventDate: campaign.eventDate, eventLocation: campaign.eventLocation,
      // Every planned slot, with its post's status once one is written.
      slots: campaign.calendar.map(slot => {
        const asset = campaign.assets.find(item => item.slotKey === slot.key);
        return { slotKey: slot.key, channel: slot.channel, scheduledFor: asset?.scheduledFor ?? slot.scheduledFor, status: asset?.status ?? 'not_written' };
      }),
    })),
  };
}
