import { randomUUID } from 'node:crypto';
import { database as db, transaction as withTransaction } from '@growthx/storage';
import type {
  ConsentBasis, Contact, ContactChannel, ContactChannelKind, ContactKind, MessageStatus, OutreachMessage, OutreachThread, SaveContactInput,
  SuppressionEntry, SuppressionReason, ThreadStatus,
} from '../../contracts/outreach';
import { WorkspaceNotFound } from '../workspace/repository';

// Contacts, threads, messages and suppression, scoped to one workspace. Every
// lookup filters by workspace_id, so one workspace can never read or attach
// another's records. Nothing here sends a message: outbound rows start as
// drafts and only the executor (behind an approval) may move them on.

const KINDS: ContactKind[] = ['role_inbox', 'person'];
const BASES: ConsentBasis[] = ['published_for_contact', 'legitimate_interest', 'opt_in', 'existing_relationship'];
const CHANNELS: ContactChannelKind[] = ['email', 'form', 'linkedin', 'phone'];
const REASONS: SuppressionReason[] = ['unsubscribe', 'bounce', 'complaint', 'manual'];
const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** An outbound message was refused because its recipient is suppressed. */
export class SuppressedRecipient extends Error {
  readonly code = 'SUPPRESSED_RECIPIENT';
  constructor(readonly address: string) { super(`${address} is on the suppression list (unsubscribed, bounced or blocked); nothing can be sent to it.`); }
}

function now(): string { return new Date().toISOString(); }
const id = (prefix: string) => `${prefix}_${randomUUID()}`;
type Row = Record<string, unknown>;
const text = (record: Row, key: string) => record[key] == null ? null : String(record[key]);

function requireWorkspace(workspaceId: string): void {
  if (!db().prepare('SELECT 1 FROM workspaces WHERE id = ?').get(workspaceId)) throw new WorkspaceNotFound('Workspace was not found.');
}

function required(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${field} is required.`);
  if (value.length > max) throw new TypeError(`${field} must be at most ${max} characters.`);
  return value.trim();
}

function optional(value: unknown, field: string, max: number): string | null {
  return value === undefined || value === null || value === '' ? null : required(value, field, max);
}

function httpsUrl(value: unknown, field: string): string {
  const raw = required(value, field, 1_000);
  let url: URL;
  try { url = new URL(raw); } catch { throw new TypeError(`${field} must be a full URL.`); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new TypeError(`${field} must be an HTTPS URL without credentials.`);
  url.hash = '';
  return url.toString();
}

/** Lower-case, trimmed; emails must look like an address. */
export function normalizeAddress(channel: ContactChannelKind, value: unknown): string {
  const address = required(value, 'address', 320).toLowerCase();
  if (channel === 'email' && !EMAIL.test(address)) throw new TypeError('Enter a valid email address.');
  if ((channel === 'form' || channel === 'linkedin') && !address.startsWith('https://')) throw new TypeError(`A ${channel} address must be an HTTPS URL.`);
  return address;
}

function belongs(table: 'projects' | 'opportunities' | 'contacts' | 'contact_channels' | 'outreach_threads', workspaceId: string, recordId: string | null, label: string): void {
  if (recordId && !db().prepare(`SELECT 1 FROM ${table} WHERE id = ? AND workspace_id = ?`).get(recordId, workspaceId)) throw new WorkspaceNotFound(`${label} was not found in this workspace.`);
}

export function isSuppressed(workspaceId: string, channel: ContactChannelKind, address: string): boolean {
  return Boolean(db().prepare('SELECT 1 FROM suppression_list WHERE workspace_id = ? AND channel = ? AND address = ?').get(workspaceId, channel, address.trim().toLowerCase()));
}

function mapChannel(workspaceId: string, record: Row): ContactChannel {
  const channel = record.channel as ContactChannelKind;
  return {
    id: String(record.id), contactId: String(record.contact_id), channel, address: String(record.address), verified: Number(record.verified) === 1,
    verifiedAt: text(record, 'verified_at'), sourceUrl: String(record.source_url), suppressed: isSuppressed(workspaceId, channel, String(record.address)), createdAt: String(record.created_at),
  };
}

function mapContact(workspaceId: string, record: Row): Contact {
  const channels = (db().prepare('SELECT * FROM contact_channels WHERE workspace_id = ? AND contact_id = ? ORDER BY created_at, rowid').all(workspaceId, String(record.id)) as Row[]).map(item => mapChannel(workspaceId, item));
  return {
    id: String(record.id), projectId: text(record, 'project_id'), opportunityId: text(record, 'opportunity_id'), organization: String(record.organization),
    name: text(record, 'name'), roleTitle: text(record, 'role_title'), kind: record.kind as ContactKind, sourceUrl: String(record.source_url),
    consentBasis: record.consent_basis as ConsentBasis, notes: text(record, 'notes'), channels, createdAt: String(record.created_at), updatedAt: String(record.updated_at),
  };
}

function mapThread(record: Row): OutreachThread {
  return {
    id: String(record.id), projectId: text(record, 'project_id'), opportunityId: text(record, 'opportunity_id'), contactId: String(record.contact_id),
    channelId: String(record.channel_id), subject: String(record.subject), status: record.status as ThreadStatus, createdAt: String(record.created_at), updatedAt: String(record.updated_at),
  };
}

function mapMessage(record: Row): OutreachMessage {
  return {
    id: String(record.id), threadId: String(record.thread_id), direction: record.direction as OutreachMessage['direction'], status: record.status as MessageStatus,
    fromAddress: text(record, 'from_address'), toAddress: String(record.to_address), subject: String(record.subject), body: String(record.body),
    provider: text(record, 'provider'), providerMessageId: text(record, 'provider_message_id'), simulated: Number(record.simulated) === 1,
    scheduledFor: text(record, 'scheduled_for'), sentAt: text(record, 'sent_at'), receivedAt: text(record, 'received_at'), createdAt: String(record.created_at), updatedAt: String(record.updated_at),
  };
}

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

/** saveContact without its own transaction, for callers already inside one. */
export function insertContact(workspaceId: string, input: SaveContactInput): Contact {
  const organization = required(input.organization, 'organization', 200);
  if (!KINDS.includes(input.kind)) throw new TypeError('Contact kind must be role_inbox or person.');
  if (!BASES.includes(input.consentBasis)) throw new TypeError('Every contact needs a consent basis: published_for_contact, legitimate_interest, opt_in or existing_relationship.');
  const sourceUrl = httpsUrl(input.sourceUrl, 'Contact source URL');
  const name = optional(input.name, 'name', 200);
  if (input.kind === 'person' && !name) throw new TypeError('A person contact needs a name; use role_inbox for a shared address.');
  if (!Array.isArray(input.channels) || input.channels.length === 0 || input.channels.length > 5) throw new TypeError('A contact needs one to five channels.');
  const projectId = input.projectId ?? null;
  const opportunityId = input.opportunityId ?? null;
  belongs('projects', workspaceId, projectId, 'Project');
  belongs('opportunities', workspaceId, opportunityId, 'Opportunity');
  const channels = input.channels.map(item => {
    if (!CHANNELS.includes(item.channel)) throw new TypeError('Unknown contact channel.');
    return { channel: item.channel, address: normalizeAddress(item.channel, item.address), verified: item.verified === true, sourceUrl: httpsUrl(item.sourceUrl ?? input.sourceUrl, 'Channel source URL') };
  });
  const timestamp = now();
  const contactId = id('contact');
  db().prepare(`INSERT INTO contacts(id, workspace_id, project_id, opportunity_id, organization, name, role_title, kind, source_url, consent_basis, notes, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(contactId, workspaceId, projectId, opportunityId, organization, name, optional(input.roleTitle, 'roleTitle', 200), input.kind, sourceUrl, input.consentBasis, optional(input.notes, 'notes', 1_000), timestamp, timestamp);
  for (const channel of channels) {
    const existing = db().prepare('SELECT contact_id FROM contact_channels WHERE workspace_id = ? AND channel = ? AND address = ?').get(workspaceId, channel.channel, channel.address) as Row | undefined;
    if (existing) throw new TypeError(`${channel.address} already belongs to another contact in this workspace.`);
    db().prepare(`INSERT INTO contact_channels(id, workspace_id, contact_id, channel, address, verified, verified_at, source_url, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id('channel'), workspaceId, contactId, channel.channel, channel.address, channel.verified ? 1 : 0, channel.verified ? timestamp : null, channel.sourceUrl, timestamp);
  }
  return mapContact(workspaceId, db().prepare('SELECT * FROM contacts WHERE id = ?').get(contactId) as Row);
}

/** Save a contact. It needs an HTTPS source URL and a consent basis; each channel cites where it was found. */
export function saveContact(workspaceId: string, input: SaveContactInput): Contact {
  requireWorkspace(workspaceId);
  return withTransaction(() => insertContact(workspaceId, input));
}

export function readContact(workspaceId: string, contactId: string): Contact {
  requireWorkspace(workspaceId);
  const record = db().prepare('SELECT * FROM contacts WHERE id = ? AND workspace_id = ?').get(contactId, workspaceId) as Row | undefined;
  if (!record) throw new WorkspaceNotFound('Contact was not found in this workspace.');
  return mapContact(workspaceId, record);
}

export function listContacts(workspaceId: string, filter: { projectId?: string; opportunityId?: string } = {}): Contact[] {
  requireWorkspace(workspaceId);
  const records = db().prepare(`SELECT * FROM contacts WHERE workspace_id = ? AND (? IS NULL OR project_id = ?) AND (? IS NULL OR opportunity_id = ?) ORDER BY created_at, rowid`)
    .all(workspaceId, filter.projectId ?? null, filter.projectId ?? null, filter.opportunityId ?? null, filter.opportunityId ?? null) as Row[];
  return records.map(record => mapContact(workspaceId, record));
}

// ---------------------------------------------------------------------------
// Threads and messages
// ---------------------------------------------------------------------------

/** The mailbox outreach is sent from, as shown on approvals. An address, not a credential. */
export function sendingAccount(env: Record<string, string | undefined> = process.env): string {
  return env.EMAIL_FROM?.trim() || 'outreach@demo.growthx.invalid';
}

/**
 * The open thread to this contact channel in this project, or a new one (call
 * inside a transaction). Reusing it keeps a sequence in one conversation.
 */
export function insertThread(workspaceId: string, input: { contactId: string; channelId: string; subject: string; projectId?: string | null; opportunityId?: string | null }): OutreachThread {
  const existing = db().prepare(`SELECT * FROM outreach_threads WHERE workspace_id = ? AND contact_id = ? AND channel_id = ? AND status IN ('open', 'replied') AND (project_id IS ? OR project_id = ?)
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(workspaceId, input.contactId, input.channelId, input.projectId ?? null, input.projectId ?? null) as Row | undefined;
  if (existing) return mapThread(existing);
  return createThreadRecord(workspaceId, input);
}

export function openThread(workspaceId: string, input: { contactId: string; channelId: string; subject: string; projectId?: string | null; opportunityId?: string | null }): OutreachThread {
  requireWorkspace(workspaceId);
  return withTransaction(() => createThreadRecord(workspaceId, input));
}

function createThreadRecord(workspaceId: string, input: { contactId: string; channelId: string; subject: string; projectId?: string | null; opportunityId?: string | null }): OutreachThread {
  belongs('contacts', workspaceId, input.contactId, 'Contact');
  const channel = db().prepare('SELECT * FROM contact_channels WHERE id = ? AND workspace_id = ? AND contact_id = ?').get(input.channelId, workspaceId, input.contactId) as Row | undefined;
  if (!channel) throw new WorkspaceNotFound('That channel does not belong to this contact in this workspace.');
  belongs('projects', workspaceId, input.projectId ?? null, 'Project');
  belongs('opportunities', workspaceId, input.opportunityId ?? null, 'Opportunity');
  const threadId = id('thread'); const timestamp = now();
  const suppressed = isSuppressed(workspaceId, channel.channel as ContactChannelKind, String(channel.address));
  db().prepare(`INSERT INTO outreach_threads(id, workspace_id, project_id, opportunity_id, contact_id, channel_id, subject, status, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(threadId, workspaceId, input.projectId ?? null, input.opportunityId ?? null, input.contactId, input.channelId, required(input.subject, 'subject', 300), suppressed ? 'suppressed' : 'open', timestamp, timestamp);
  return mapThread(db().prepare('SELECT * FROM outreach_threads WHERE id = ?').get(threadId) as Row);
}

export function readThread(workspaceId: string, threadId: string): { thread: OutreachThread; contact: Contact; messages: OutreachMessage[] } {
  requireWorkspace(workspaceId);
  const record = db().prepare('SELECT * FROM outreach_threads WHERE id = ? AND workspace_id = ?').get(threadId, workspaceId) as Row | undefined;
  if (!record) throw new WorkspaceNotFound('Thread was not found in this workspace.');
  const messages = (db().prepare('SELECT * FROM messages WHERE workspace_id = ? AND thread_id = ? ORDER BY created_at, rowid').all(workspaceId, threadId) as Row[]).map(mapMessage);
  return { thread: mapThread(record), contact: readContact(workspaceId, String(record.contact_id)), messages };
}

export function listThreads(workspaceId: string, filter: { projectId?: string } = {}): OutreachThread[] {
  requireWorkspace(workspaceId);
  return (db().prepare('SELECT * FROM outreach_threads WHERE workspace_id = ? AND (? IS NULL OR project_id = ?) ORDER BY created_at, rowid')
    .all(workspaceId, filter.projectId ?? null, filter.projectId ?? null) as Row[]).map(mapThread);
}

function isSuppressionAbort(error: unknown): boolean {
  return error instanceof Error && /SUPPRESSED_RECIPIENT/.test(error.message);
}

/**
 * Stage an outbound message as a draft on a thread (call inside a transaction).
 * It goes to the thread's channel address and is refused when that address is suppressed.
 */
export function insertOutboundDraft(workspaceId: string, input: { threadId: string; subject?: string; body: string; scheduledFor?: string | null; simulated?: boolean; fromAddress?: string | null }): OutreachMessage {
  const thread = db().prepare(`SELECT t.*, c.channel AS channel_kind, c.address AS channel_address FROM outreach_threads t JOIN contact_channels c ON c.id = t.channel_id AND c.workspace_id = t.workspace_id
    WHERE t.id = ? AND t.workspace_id = ?`).get(input.threadId, workspaceId) as Row | undefined;
  if (!thread) throw new WorkspaceNotFound('Thread was not found in this workspace.');
  const address = String(thread.channel_address);
  if (isSuppressed(workspaceId, thread.channel_kind as ContactChannelKind, address)) throw new SuppressedRecipient(address);
  if (thread.status === 'closed') throw new TypeError('This thread is closed.');
  const scheduledFor = input.scheduledFor ? new Date(required(input.scheduledFor, 'scheduledFor', 40)).toISOString() : null;
  const messageId = id('message'); const timestamp = now();
  try {
    db().prepare(`INSERT INTO messages(id, workspace_id, thread_id, direction, status, from_address, to_address, subject, body, provider, provider_message_id, simulated, scheduled_for, sent_at, received_at, created_at, updated_at)
      VALUES(?, ?, ?, 'outbound', 'draft', ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL, ?, ?)`)
      .run(messageId, workspaceId, input.threadId, optional(input.fromAddress, 'fromAddress', 320), address, optional(input.subject, 'subject', 300) ?? String(thread.subject),
        required(input.body, 'body', 20_000), input.simulated ? 1 : 0, scheduledFor, timestamp, timestamp);
  } catch (error) {
    if (isSuppressionAbort(error)) throw new SuppressedRecipient(address);
    throw error;
  }
  return mapMessage(db().prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as Row);
}

export function addOutboundDraft(workspaceId: string, input: Parameters<typeof insertOutboundDraft>[1]): OutreachMessage {
  requireWorkspace(workspaceId);
  return withTransaction(() => insertOutboundDraft(workspaceId, input));
}

/** Change an outbound message's status. Moving it out of cancelled to a suppressed address is refused by the database. */
export function setMessageStatus(workspaceId: string, messageId: string, status: MessageStatus, details: { provider?: string; providerMessageId?: string; sentAt?: string } = {}): OutreachMessage {
  requireWorkspace(workspaceId);
  return withTransaction(() => {
    const record = db().prepare('SELECT * FROM messages WHERE id = ? AND workspace_id = ?').get(messageId, workspaceId) as Row | undefined;
    if (!record) throw new WorkspaceNotFound('Message was not found in this workspace.');
    try {
      db().prepare(`UPDATE messages SET status = ?, provider = COALESCE(?, provider), provider_message_id = COALESCE(?, provider_message_id), sent_at = COALESCE(?, sent_at), updated_at = ? WHERE id = ?`)
        .run(status, details.provider ?? null, details.providerMessageId ?? null, details.sentAt ?? null, now(), messageId);
    } catch (error) {
      if (isSuppressionAbort(error)) throw new SuppressedRecipient(String(record.to_address));
      throw error;
    }
    return mapMessage(db().prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as Row);
  });
}

/**
 * Record an inbound message once per provider message ID. It joins the given
 * thread, or the newest thread to the sender's address. The body is untrusted data.
 */
export function insertInboundMessage(workspaceId: string, input: {
  threadId?: string | null; fromAddress: string; toAddress?: string | null; subject: string; body: string; provider: string; providerMessageId: string; simulated?: boolean; receivedAt: string;
}): { duplicate: boolean; message: OutreachMessage | null; thread: OutreachThread | null } {
  const providerMessageId = required(input.providerMessageId, 'providerMessageId', 300);
  const existing = db().prepare('SELECT * FROM messages WHERE provider_message_id = ?').get(providerMessageId) as Row | undefined;
  if (existing) {
    if (String(existing.workspace_id) !== workspaceId) throw new TypeError('This provider message ID is already recorded elsewhere.');
    return { duplicate: true, message: mapMessage(existing), thread: mapThread(db().prepare('SELECT * FROM outreach_threads WHERE id = ?').get(String(existing.thread_id)) as Row) };
  }
  const from = normalizeAddress('email', input.fromAddress);
  const thread = (input.threadId
    ? db().prepare('SELECT * FROM outreach_threads WHERE id = ? AND workspace_id = ?').get(input.threadId, workspaceId)
    : db().prepare(`SELECT t.* FROM outreach_threads t JOIN contact_channels c ON c.id = t.channel_id WHERE t.workspace_id = ? AND c.channel = 'email' AND c.address = ? ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1`).get(workspaceId, from)) as Row | undefined;
  if (!thread) return { duplicate: false, message: null, thread: null };
  const messageId = id('message'); const timestamp = now();
  db().prepare(`INSERT INTO messages(id, workspace_id, thread_id, direction, status, from_address, to_address, subject, body, provider, provider_message_id, simulated, scheduled_for, sent_at, received_at, created_at, updated_at)
    VALUES(?, ?, ?, 'inbound', 'received', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`)
    .run(messageId, workspaceId, String(thread.id), from, optional(input.toAddress, 'toAddress', 320) ?? '', required(input.subject, 'subject', 500), required(input.body, 'body', 50_000),
      required(input.provider, 'provider', 60), providerMessageId, input.simulated ? 1 : 0, new Date(input.receivedAt).toISOString(), timestamp, timestamp);
  if (thread.status === 'open') db().prepare(`UPDATE outreach_threads SET status = 'replied', updated_at = ? WHERE id = ?`).run(timestamp, String(thread.id));
  return { duplicate: false, message: mapMessage(db().prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as Row), thread: mapThread(db().prepare('SELECT * FROM outreach_threads WHERE id = ?').get(String(thread.id)) as Row) };
}

export function recordInboundMessage(workspaceId: string, input: Parameters<typeof insertInboundMessage>[1]): ReturnType<typeof insertInboundMessage> {
  requireWorkspace(workspaceId);
  return withTransaction(() => insertInboundMessage(workspaceId, input));
}

// ---------------------------------------------------------------------------
// Suppression
// ---------------------------------------------------------------------------

/**
 * Suppress an address (call inside a transaction): unsent outbound messages to
 * it are cancelled and its threads are marked suppressed. Repeating it is a no-op.
 */
export function applySuppression(workspaceId: string, input: { channel?: ContactChannelKind; address: string; reason: SuppressionReason; source?: string | null }): { added: boolean; cancelledMessages: number } {
  const channel = input.channel ?? 'email';
  if (!CHANNELS.includes(channel)) throw new TypeError('Unknown channel.');
  if (!REASONS.includes(input.reason)) throw new TypeError('Suppression reason must be unsubscribe, bounce, complaint or manual.');
  const address = normalizeAddress(channel, input.address);
  const timestamp = now();
  const added = Number(db().prepare(`INSERT INTO suppression_list(workspace_id, channel, address, reason, source, created_at) VALUES(?, ?, ?, ?, ?, ?)
    ON CONFLICT(workspace_id, channel, address) DO NOTHING`).run(workspaceId, channel, address, input.reason, optional(input.source, 'source', 300), timestamp).changes) > 0;
  const cancelled = db().prepare(`UPDATE messages SET status = 'cancelled', updated_at = ? WHERE workspace_id = ? AND direction = 'outbound' AND status IN ('draft', 'queued') AND lower(trim(to_address)) = ?`)
    .run(timestamp, workspaceId, address);
  db().prepare(`UPDATE outreach_threads SET status = 'suppressed', updated_at = ? WHERE workspace_id = ? AND channel_id IN (SELECT id FROM contact_channels WHERE workspace_id = ? AND channel = ? AND address = ?)`)
    .run(timestamp, workspaceId, workspaceId, channel, address);
  return { added, cancelledMessages: Number(cancelled.changes) };
}

export function suppressAddress(workspaceId: string, input: Parameters<typeof applySuppression>[1]): ReturnType<typeof applySuppression> {
  requireWorkspace(workspaceId);
  return withTransaction(() => applySuppression(workspaceId, input));
}

export function listSuppressions(workspaceId: string): SuppressionEntry[] {
  requireWorkspace(workspaceId);
  return (db().prepare('SELECT * FROM suppression_list WHERE workspace_id = ? ORDER BY created_at, address').all(workspaceId) as Row[]).map(record => ({
    channel: record.channel as ContactChannelKind, address: String(record.address), reason: record.reason as SuppressionReason, source: text(record, 'source'), createdAt: String(record.created_at),
  }));
}
