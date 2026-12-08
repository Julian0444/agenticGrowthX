import { randomUUID } from 'node:crypto';
import { database as db } from '@growthx/storage';
import { readApproval } from '../approvals/store';
import { receiveReply, type ReceiveReplyResult } from './inbox';

// Simulated organizer replies for the course demo. They answer an email that
// was itself only simulated, are stored with simulated = true, and go through
// the same path as a real reply: labeled by code, then read by Partnerships.

export const DEMO_REPLIES = {
  pricing: { subject: 'Re: Sponsorship', body: 'Thanks for reaching out! Our Gold sponsorship is $5,000 and includes a booth and a 10-minute talk slot. Silver is $2,500 and includes a booth only. Happy to send the full prospectus.' },
  interested: { subject: 'Re: Sponsorship', body: 'This sounds interesting. Could we set up a call next week to talk it through?' },
  decline: { subject: 'Re: Sponsorship', body: 'Thanks, but we are not taking on new sponsors this year.' },
  out_of_office: { subject: 'Out of office', body: 'I am out of the office until Monday with limited access to email.' },
  unsubscribe: { subject: 'Re: Sponsorship', body: 'Please unsubscribe me and remove me from your list.' },
} as const;

export type DemoReplyKind = keyof typeof DEMO_REPLIES;
export const isDemoReplyKind = (value: unknown): value is DemoReplyKind => typeof value === 'string' && Object.hasOwn(DEMO_REPLIES, value);

type Row = Record<string, unknown>;

/** Simulate the organizer answering one sent (simulated) email. */
export function simulateReplyToMessage(workspaceId: string, messageId: string, kind: DemoReplyKind): ReceiveReplyResult {
  const sent = db().prepare(`SELECT * FROM messages WHERE id = ? AND workspace_id = ? AND direction = 'outbound'`).get(messageId, workspaceId) as Row | undefined;
  if (!sent) throw new TypeError('That email was not found.');
  if (sent.status !== 'sent') throw new TypeError('Approve the email first: only a sent email can get a reply.');
  if (Number(sent.simulated) !== 1) throw new TypeError('Only simulated emails can get a simulated reply.');
  const template = DEMO_REPLIES[kind];
  return receiveReply(workspaceId, {
    threadId: String(sent.thread_id), fromAddress: String(sent.to_address), toAddress: sent.from_address == null ? null : String(sent.from_address),
    subject: template.subject, body: template.body, provider: 'demo', providerMessageId: `demo-reply-${randomUUID()}`, simulated: true, receivedAt: new Date().toISOString(),
  });
}

/** The same, starting from the approval request the person approved. */
export function simulateReplyToApproval(workspaceId: string, approvalId: string, kind: DemoReplyKind): ReceiveReplyResult {
  const approval = readApproval(workspaceId, approvalId);
  const messageId = approval.kind === 'send_email' ? approval.payload.messageId : null;
  if (typeof messageId !== 'string') throw new TypeError('Only an approved email can get a reply.');
  return simulateReplyToMessage(workspaceId, messageId, kind);
}
