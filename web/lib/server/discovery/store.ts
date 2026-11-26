import { randomUUID } from 'node:crypto';
import { database as db, transaction as withTransaction } from '@growthx/storage';
import type {
  ClaimRecord, ClaimStatus, ClaimSubjectType, DiscoveredEvent, DiscoveredEventStatus, SaveClaimInput, UpsertDiscoveredEventInput,
} from '../../contracts/discovery';
import { WorkspaceNotFound } from '../workspace/repository';
import { SourceRefused, findSource } from './sources';

// Events found on the live web and the claims behind their fields. This is
// the writable discovery store; the research catalog stays read-only.

const CLAIM_STATUSES: ClaimStatus[] = ['supported', 'pending', 'conflicting'];
const SUBJECT_TYPES: ClaimSubjectType[] = ['discovered_event'];
const TRACKING_PARAMS = /^(utm_|fbclid$|gclid$|mc_eid$|mc_cid$|ref$|ref_src$)/i;

function now(): string { return new Date().toISOString(); }

function requireWorkspace(workspaceId: string): void {
  if (!db().prepare('SELECT 1 FROM workspaces WHERE id = ?').get(workspaceId)) throw new WorkspaceNotFound('Workspace was not found.');
}

function optional(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > max) throw new TypeError(`${field} must be text of at most ${max} characters.`);
  return value.trim() || null;
}

function isoDate(value: unknown, field: string): string | null {
  const text = optional(value, field, 10);
  if (text === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) throw new TypeError(`${field} must be a date like 2027-03-14.`);
  return text;
}

function isoTime(value: unknown, field: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw new TypeError(`${field} must be a date and time.`);
  return new Date(value).toISOString();
}

/** HTTPS only, no credentials, fragment or tracking parameters, lower-case host. */
export function canonicalUrl(raw: unknown, field = 'url'): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new TypeError(`${field} is required.`);
  if (raw.length > 1_000) throw new TypeError(`${field} is too long.`);
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new TypeError(`${field} must be a full URL.`); }
  if (url.protocol !== 'https:') throw new TypeError(`${field} must be an HTTPS URL.`);
  if (url.username || url.password) throw new TypeError(`${field} cannot carry credentials.`);
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
  url.hostname = url.hostname.toLowerCase();
  return url.toString();
}

/** Content from a blocked source may not be stored at all. */
function refuseBlocked(url: string): void {
  const source = findSource(new URL(url).hostname);
  if (source?.status === 'blocked') {
    throw new SourceRefused({ allowed: false, purpose: 'verify', host: new URL(url).hostname, source, reason: `${source.platform} is blocked: ${source.tosNote}` });
  }
}

function mapEvent(record: Record<string, unknown>): DiscoveredEvent {
  const text = (key: string) => record[key] == null ? null : String(record[key]);
  return {
    id: String(record.id), catalogEditionId: text('catalog_edition_id'), title: String(record.title), startsOn: text('starts_on'), endsOn: text('ends_on'),
    city: text('city'), country: text('country'), venue: text('venue'), organizer: text('organizer'), url: String(record.url),
    status: record.status as DiscoveredEventStatus, firstSeenAt: String(record.first_seen_at), lastVerifiedAt: text('last_verified_at'),
    createdAt: String(record.created_at), updatedAt: String(record.updated_at),
  };
}

function mapClaim(record: Record<string, unknown>): ClaimRecord {
  return {
    id: String(record.id), subjectType: record.subject_type as ClaimSubjectType, subjectId: String(record.subject_id), field: String(record.field),
    value: String(record.value), status: record.status as ClaimStatus, sourceUrl: String(record.source_url), observedAt: String(record.observed_at), createdAt: String(record.created_at),
  };
}

/**
 * Record an event seen on the web, keyed by its canonical page URL. Seeing the
 * same page again updates the fields that were given and keeps the others.
 */
export function upsertDiscoveredEvent(workspaceId: string, input: UpsertDiscoveredEventInput): { event: DiscoveredEvent; created: boolean } {
  requireWorkspace(workspaceId);
  const url = canonicalUrl(input.url);
  refuseBlocked(url);
  const title = optional(input.title, 'title', 300);
  if (!title) throw new TypeError('A discovered event needs a title.');
  const fields = {
    starts_on: isoDate(input.startsOn, 'startsOn'), ends_on: isoDate(input.endsOn, 'endsOn'),
    city: optional(input.city, 'city', 120), country: optional(input.country, 'country', 120), venue: optional(input.venue, 'venue', 300),
    organizer: optional(input.organizer, 'organizer', 300), catalog_edition_id: optional(input.catalogEditionId, 'catalogEditionId', 200),
  };
  if (fields.starts_on && fields.ends_on && fields.ends_on < fields.starts_on) throw new TypeError('An event cannot end before it starts.');
  const observedAt = isoTime(input.observedAt, 'observedAt');
  return withTransaction(() => {
    const existing = db().prepare('SELECT * FROM discovered_events WHERE workspace_id = ? AND url = ?').get(workspaceId, url) as Record<string, unknown> | undefined;
    const timestamp = now();
    if (existing) {
      const updates = Object.entries({ title, ...fields }).filter(([, value]) => value !== null);
      const assignments = updates.map(([key]) => `${key} = ?`).join(', ');
      db().prepare(`UPDATE discovered_events SET ${assignments ? `${assignments}, ` : ''}updated_at = ? WHERE id = ?`)
        .run(...updates.map(([, value]) => value as string), timestamp, String(existing.id));
      return { event: mapEvent(db().prepare('SELECT * FROM discovered_events WHERE id = ?').get(String(existing.id)) as Record<string, unknown>), created: false };
    }
    const eventId = `disc_${randomUUID()}`;
    db().prepare(`INSERT INTO discovered_events(id, workspace_id, catalog_edition_id, title, starts_on, ends_on, city, country, venue, organizer, url, status, first_seen_at, created_at, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?, ?, ?)`)
      .run(eventId, workspaceId, fields.catalog_edition_id, title, fields.starts_on, fields.ends_on, fields.city, fields.country, fields.venue, fields.organizer, url, observedAt, timestamp, timestamp);
    return { event: mapEvent(db().prepare('SELECT * FROM discovered_events WHERE id = ?').get(eventId) as Record<string, unknown>), created: true };
  });
}

export function readDiscoveredEvent(workspaceId: string, eventId: string): DiscoveredEvent {
  requireWorkspace(workspaceId);
  const record = db().prepare('SELECT * FROM discovered_events WHERE id = ? AND workspace_id = ?').get(eventId, workspaceId) as Record<string, unknown> | undefined;
  if (!record) throw new WorkspaceNotFound('Discovered event was not found in this workspace.');
  return mapEvent(record);
}

export function listDiscoveredEvents(workspaceId: string): DiscoveredEvent[] {
  requireWorkspace(workspaceId);
  return (db().prepare(`SELECT * FROM discovered_events WHERE workspace_id = ? AND status <> 'rejected' ORDER BY starts_on IS NULL, starts_on, rowid`).all(workspaceId) as Array<Record<string, unknown>>).map(mapEvent);
}

/**
 * Save one field value as one source stated it. Every claim needs an HTTPS
 * source URL; a claim from a blocked source is refused.
 */
export function saveClaim(workspaceId: string, input: SaveClaimInput): ClaimRecord {
  requireWorkspace(workspaceId);
  if (!SUBJECT_TYPES.includes(input.subjectType)) throw new TypeError('Unknown claim subject type.');
  if (typeof input.field !== 'string' || !/^[a-z][A-Za-z0-9_]{0,39}$/.test(input.field)) throw new TypeError('Claim field must be a short identifier such as startsOn.');
  if (typeof input.value !== 'string' || !input.value.trim() || input.value.length > 2_000) throw new TypeError('Claim value must be non-empty text of at most 2000 characters.');
  if (!CLAIM_STATUSES.includes(input.status)) throw new TypeError('Claim status must be supported, pending or conflicting.');
  const sourceUrl = canonicalUrl(input.sourceUrl, 'Claim source URL');
  refuseBlocked(sourceUrl);
  const observedAt = isoTime(input.observedAt, 'observedAt');
  return withTransaction(() => {
    readDiscoveredEvent(workspaceId, input.subjectId);
    const claimId = `claim_${randomUUID()}`;
    db().prepare(`INSERT INTO claims(id, workspace_id, subject_type, subject_id, field, value, status, source_url, observed_at, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(claimId, workspaceId, input.subjectType, input.subjectId, input.field, input.value.trim(), input.status, sourceUrl, observedAt, now());
    return mapClaim(db().prepare('SELECT * FROM claims WHERE id = ?').get(claimId) as Record<string, unknown>);
  });
}

export function listClaims(workspaceId: string, subjectType: ClaimSubjectType, subjectId: string): ClaimRecord[] {
  requireWorkspace(workspaceId);
  return (db().prepare('SELECT * FROM claims WHERE workspace_id = ? AND subject_type = ? AND subject_id = ? ORDER BY field, observed_at, rowid')
    .all(workspaceId, subjectType, subjectId) as Array<Record<string, unknown>>).map(mapClaim);
}
