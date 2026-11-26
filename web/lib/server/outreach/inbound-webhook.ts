import { createHmac, timingSafeEqual } from 'node:crypto';
import { database as db, transaction as withTransaction } from '@growthx/storage';
import { metricFromEmailEvent } from '../analytics/adapters/sources';
import { recordEmailEvent } from '../analytics/ingest';
import { receiveReply, suppressAndWithdraw, type ReceiveReplyResult } from './inbox';
import { threadFromReplyAddress, tokenSecret } from './tokens';

// The inbound email webhook. Requests are signed in the Svix format (used by
// Resend and others): HMAC-SHA256 over "id.timestamp.body" with the
// endpoint's whsec_ secret, within five minutes. Replies are routed by the
// signed reply-to address on the thread; bounces suppress the recipient.
// Payload field names vary by provider, so normalizeInbound accepts the
// common shapes; confirm them against the provider before going live.

const TOLERANCE_SECONDS = 300;

export interface WebhookHeaders { id: string | null; timestamp: string | null; signature: string | null }

export function verifyWebhookSignature(rawBody: string, headers: WebhookHeaders, secret: string | null | undefined, now: Date = new Date()): boolean {
  if (!secret || !headers.id || !headers.timestamp || !headers.signature) return false;
  const timestamp = Number(headers.timestamp);
  if (!Number.isFinite(timestamp) || Math.abs(now.getTime() / 1000 - timestamp) > TOLERANCE_SECONDS) return false;
  const key = secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret, 'utf8');
  const expected = createHmac('sha256', key).update(`${headers.id}.${headers.timestamp}.${rawBody}`).digest();
  return headers.signature.split(' ').some(entry => {
    const [version, value] = entry.split(',');
    if (version !== 'v1' || !value) return false;
    const given = Buffer.from(value, 'base64');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/** Test helper and documentation of the format: the header a sender would compute. */
export function signWebhook(rawBody: string, id: string, timestamp: number, secret: string): string {
  const key = secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret, 'utf8');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest('base64')}`;
}

export interface InboundEmail {
  event: 'received' | 'bounced' | 'complained' | 'unknown';
  from: string | null;
  to: string[];
  subject: string;
  text: string;
  /** The email's own Message-ID header, when the provider passes it. */
  messageId: string | null;
  /** For bounces: the provider ID of the email that bounced. */
  providerEmailId: string | null;
  bouncedRecipients: string[];
}

const ADDRESS = /[^\s<>"',;]+@[^\s<>"',;]+\.[^\s<>"',;]+/;
function address(value: unknown): string | null {
  const raw = typeof value === 'string' ? value : value && typeof value === 'object' ? String((value as { email?: unknown; address?: unknown }).email ?? (value as { address?: unknown }).address ?? '') : '';
  return raw.match(ADDRESS)?.[0].toLowerCase() ?? null;
}
const list = (value: unknown): string[] => (Array.isArray(value) ? value : value ? [value] : []).map(address).filter((item): item is string => Boolean(item));

export function normalizeInbound(payload: unknown): InboundEmail {
  const root = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  const data = root.data && typeof root.data === 'object' ? root.data as Record<string, unknown> : root;
  const type = String(root.type ?? root.event ?? data.type ?? '').toLowerCase();
  const headers = data.headers && typeof data.headers === 'object' && !Array.isArray(data.headers) ? data.headers as Record<string, unknown> : {};
  const header = (name: string) => { const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name); return found ? String(found[1]) : null; };
  const event: InboundEmail['event'] = /bounce/.test(type) ? 'bounced' : /complain/.test(type) ? 'complained' : /receiv|inbound/.test(type) || data.text || data.body || data.plain ? 'received' : 'unknown';
  return {
    event, from: address(data.from), to: list(data.to), subject: String(data.subject ?? '').slice(0, 500),
    text: String(data.text ?? data.plain ?? data.body ?? '').slice(0, 50_000),
    messageId: String(data.message_id ?? data.messageId ?? header('message-id') ?? '').trim() || null,
    providerEmailId: String(data.email_id ?? data.emailId ?? '').trim() || null,
    bouncedRecipients: event === 'bounced' || event === 'complained' ? list(data.to ?? data.recipient ?? (data.bounce as { recipient?: unknown } | undefined)?.recipient) : [],
  };
}

export type InboundOutcome =
  | { outcome: 'recorded'; workspaceId: string; result: ReceiveReplyResult }
  | { outcome: 'suppressed'; workspaceId: string; addresses: string[] }
  | { outcome: 'metric'; recorded: boolean }
  | { outcome: 'ignored'; reason: string };

function registrable(addressValue: string): string {
  return (addressValue.split('@')[1] ?? '').split('.').slice(-2).join('.');
}

/** Handle one verified webhook event. Returns what happened; nothing is guessed. */
export function handleInboundEmail(payload: unknown, delivery: { webhookId: string; now?: Date; env?: Record<string, string | undefined> }): InboundOutcome {
  const engagement = metricFromEmailEvent(payload, delivery.webhookId);
  if (engagement) return { outcome: 'metric', recorded: withTransaction(() => recordEmailEvent(engagement)) > 0 };
  const email = normalizeInbound(payload);
  const secret = tokenSecret(delivery.env ?? process.env);
  if (email.event === 'bounced' || email.event === 'complained') {
    const sent = email.providerEmailId ? db().prepare(`SELECT * FROM messages WHERE direction = 'outbound' AND provider_message_id IN (?, ?, ?)`).get(email.providerEmailId, `resend:${email.providerEmailId}`, `gmail:${email.providerEmailId}`) as Record<string, unknown> | undefined : undefined;
    if (!sent) return { outcome: 'ignored', reason: 'The bounced email is not one this deployment sent.' };
    const workspaceId = String(sent.workspace_id);
    const addresses = [...new Set([String(sent.to_address), ...email.bouncedRecipients.filter(item => item === String(sent.to_address))])];
    withTransaction(() => {
      db().prepare(`UPDATE messages SET status = 'bounced', updated_at = ? WHERE id = ?`).run((delivery.now ?? new Date()).toISOString(), String(sent.id));
      for (const item of addresses) suppressAndWithdraw(workspaceId, { address: item, reason: email.event === 'bounced' ? 'bounce' : 'complaint', source: `webhook:${delivery.webhookId}` });
    });
    return { outcome: 'suppressed', workspaceId, addresses };
  }
  if (email.event !== 'received' || !email.from) return { outcome: 'ignored', reason: 'Not an inbound email.' };
  const threadId = email.to.map(item => threadFromReplyAddress(item, secret)).find(Boolean) ?? null;
  if (!threadId) return { outcome: 'ignored', reason: 'The email is not addressed to a thread reply address issued here.' };
  const thread = db().prepare(`SELECT t.workspace_id, c.address FROM outreach_threads t JOIN contact_channels c ON c.id = t.channel_id WHERE t.id = ?`).get(threadId) as { workspace_id: string; address: string } | undefined;
  if (!thread) return { outcome: 'ignored', reason: 'The thread no longer exists.' };
  // A reply from another organization would be a spoof or a forward to a stranger; keep only the contact's own domain.
  if (registrable(email.from) !== registrable(String(thread.address))) return { outcome: 'ignored', reason: 'The sender is not at the contact’s domain.' };
  const result = receiveReply(String(thread.workspace_id), {
    threadId, fromAddress: email.from, toAddress: email.to[0] ?? null, subject: email.subject || '(no subject)', body: email.text || '(empty reply)',
    provider: 'webhook', providerMessageId: email.messageId ? `msgid:${email.messageId}` : `webhook:${delivery.webhookId}`, simulated: false, receivedAt: (delivery.now ?? new Date()).toISOString(),
  });
  return { outcome: 'recorded', workspaceId: String(thread.workspace_id), result };
}
