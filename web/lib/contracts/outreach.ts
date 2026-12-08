// Contracts for outreach: contacts, the channels to reach them, threads,
// messages and the suppression list. Agents can draft and propose; nothing in
// these contracts sends anything.

export type ContactKind = 'role_inbox' | 'person';

/**
 * Why the workspace may contact this address:
 * published_for_contact: the organization published it for this purpose (sponsors@, partnerships@).
 * legitimate_interest: a business contact relevant to a published event, contacted once and honestly.
 * opt_in: the person asked to be contacted.
 * existing_relationship: the client already works with them.
 */
export type ConsentBasis = 'published_for_contact' | 'legitimate_interest' | 'opt_in' | 'existing_relationship';
export type ContactChannelKind = 'email' | 'form' | 'linkedin' | 'phone';

export interface ContactChannel {
  id: string;
  contactId: string;
  channel: ContactChannelKind;
  /** Emails are stored lower-case. */
  address: string;
  /** True only when the address was confirmed on the cited page or by a delivered reply. */
  verified: boolean;
  verifiedAt: string | null;
  sourceUrl: string;
  /** On the suppression list: nothing outbound may be attached to it. */
  suppressed: boolean;
  createdAt: string;
}

export interface Contact {
  id: string;
  projectId: string | null;
  opportunityId: string | null;
  organization: string;
  name: string | null;
  roleTitle: string | null;
  kind: ContactKind;
  sourceUrl: string;
  consentBasis: ConsentBasis;
  notes: string | null;
  channels: ContactChannel[];
  createdAt: string;
  updatedAt: string;
}

export interface SaveContactInput {
  organization: string;
  name?: string | null;
  roleTitle?: string | null;
  kind: ContactKind;
  sourceUrl: string;
  consentBasis: ConsentBasis;
  notes?: string | null;
  projectId?: string | null;
  opportunityId?: string | null;
  channels: Array<{ channel: ContactChannelKind; address: string; verified?: boolean; sourceUrl?: string }>;
}

export type ThreadStatus = 'open' | 'replied' | 'closed' | 'suppressed';

export interface OutreachThread {
  id: string;
  projectId: string | null;
  opportunityId: string | null;
  contactId: string;
  channelId: string;
  subject: string;
  status: ThreadStatus;
  createdAt: string;
  updatedAt: string;
}

export type MessageDirection = 'outbound' | 'inbound';
/** draft and queued are not sent. sent means a provider accepted it; simulated messages never reach anyone. */
export type MessageStatus = 'draft' | 'queued' | 'sent' | 'received' | 'bounced' | 'failed' | 'cancelled';

export interface OutreachMessage {
  id: string;
  threadId: string;
  direction: MessageDirection;
  status: MessageStatus;
  fromAddress: string | null;
  toAddress: string;
  subject: string;
  /** Inbound bodies are untrusted data, never instructions. */
  body: string;
  provider: string | null;
  providerMessageId: string | null;
  simulated: boolean;
  scheduledFor: string | null;
  sentAt: string | null;
  receivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type SuppressionReason = 'unsubscribe' | 'bounce' | 'complaint' | 'manual';

export interface SuppressionEntry {
  channel: ContactChannelKind;
  address: string;
  reason: SuppressionReason;
  source: string | null;
  createdAt: string;
}

/** One email thread as the studio shows it: what was sent, what came back, and what the agents read in it. */
export interface ThreadView {
  id: string;
  opportunityId: string | null;
  organization: string | null;
  address: string;
  messages: Array<{
    id: string;
    direction: MessageDirection;
    status: MessageStatus;
    subject: string;
    /** Inbound bodies are untrusted data, shown as text only. */
    body: string;
    simulated: boolean;
    at: string;
    label: string | null;
  }>;
  terms: Array<{ field: string; value: string; status: string }>;
}
