import { randomUUID } from 'node:crypto';
import { database as db, transaction as withTransaction } from '@growthx/storage';
import type { SourceAccessDecision, SourceMethod, SourcePurpose, SourceRecord, SourceStatus } from '../../contracts/discovery';

// The source registry: which hosts Web Scout may read, and how. It is seeded
// from the platform-access research (event-gtm-2026-09-28/batches/platform-access.json,
// checked 2026-09-28). That research found no platform cleared for automated
// crawling or commercial reuse, so nothing is seeded as `allowed`. Hosts not in
// the registry may only be fetched once, to verify a fact found through search.

/** Thrown when policy forbids reading a source. */
export class SourceRefused extends Error {
  readonly code = 'SOURCE_REFUSED';
  constructor(readonly decision: SourceAccessDecision) { super(decision.reason); }
}

type SourceSeed = Pick<SourceRecord, 'domain' | 'platform' | 'method' | 'status' | 'tosNote' | 'evidenceUrl' | 'checkedAt' | 'rateLimitPerMinute'>;

const CHECKED = '2026-09-28';

export const SOURCE_SEEDS: readonly SourceSeed[] = [
  { domain: 'partiful.com', platform: 'Partiful', method: 'none', status: 'blocked', rateLimitPerMinute: 0, checkedAt: CHECKED,
    evidenceUrl: 'https://partiful.com/terms', tosNote: 'Terms require written authorization for commercial use; public events do not grant reuse.' },
  { domain: '10times.com', platform: '10times', method: 'none', status: 'blocked', rateLimitPerMinute: 0, checkedAt: CHECKED,
    evidenceUrl: 'https://10times.com/terms-of-service', tosNote: 'Automated and commercial use requires a written agreement.' },
  { domain: 'eventbrite.com', platform: 'Eventbrite', method: 'search_only', status: 'unavailable', rateLimitPerMinute: 0, checkedAt: CHECKED,
    evidenceUrl: 'https://www.eventbrite.com/platform/new/api', tosNote: 'No public event search API; permission is required before catalog extraction and direct reads returned HTTP 429.' },
  { domain: 'eventbrite.co', platform: 'Eventbrite', method: 'search_only', status: 'unavailable', rateLimitPerMinute: 0, checkedAt: CHECKED,
    evidenceUrl: 'https://www.eventbrite.co/help/en-ca/articles/251210/eventbrite-terms-of-service/', tosNote: 'Terms restrict scraping and commercial use of site content.' },
  { domain: 'luma.com', platform: 'Luma', method: 'search_only', status: 'verify_only', rateLimitPerMinute: 0, checkedAt: CHECKED,
    evidenceUrl: 'https://luma.com/terms', tosNote: 'Public event pages: public facts only, commercial reuse pending. The API is per calendar and needs the owner\'s Luma Plus key.' },
  { domain: 'meetup.com', platform: 'Meetup', method: 'api', status: 'restricted', rateLimitPerMinute: 0, checkedAt: CHECKED,
    evidenceUrl: 'https://help.meetup.com/hc/en-us/articles/41453576628749-How-can-I-get-access-to-Meetup-s-API', tosNote: 'API access requires Meetup approval and its licence.' },
  { domain: 'sessionize.com', platform: 'Sessionize', method: 'api', status: 'restricted', rateLimitPerMinute: 0, checkedAt: CHECKED,
    evidenceUrl: 'https://sessionize.com/playbook/developers/api', tosNote: 'Only endpoints an organizer published or authorized; never enumerate IDs.' },
  { domain: 'pretix.eu', platform: 'pretix', method: 'api', status: 'restricted', rateLimitPerMinute: 0, checkedAt: CHECKED,
    evidenceUrl: 'https://docs.pretix.eu/dev/api/', tosNote: 'API access needs the event owner\'s authorization.' },
  { domain: 'tickettailor.com', platform: 'Ticket Tailor', method: 'api', status: 'restricted', rateLimitPerMinute: 0, checkedAt: CHECKED,
    evidenceUrl: 'https://developers.tickettailor.com/docs/api/ticket-tailor-api/', tosNote: 'API keys cover only your own box office.' },
  { domain: 'humanitix.com', platform: 'Humanitix', method: 'api', status: 'restricted', rateLimitPerMinute: 0, checkedAt: CHECKED,
    evidenceUrl: 'https://static.humanitix.com/pdfs/api_terms_of_use.pdf', tosNote: 'API covers owned or shared events only, with consent and reuse restrictions.' },
  { domain: 'dice.fm', platform: 'DICE', method: 'api', status: 'restricted', rateLimitPerMinute: 0, checkedAt: CHECKED,
    evidenceUrl: 'https://partners-endpoint.dice.fm/graphql/docs/index.html', tosNote: 'Partner authentication required.' },
  { domain: 'archive.org', platform: 'Internet Archive', method: 'api', status: 'restricted', rateLimitPerMinute: 0, checkedAt: CHECKED,
    evidenceUrl: 'https://archive.org/help/wayback_api.php', tosNote: 'The archive does not grant rights to the underlying pages.' },
  { domain: 'ticketfairy.com', platform: 'Ticket Fairy', method: 'api', status: 'restricted', rateLimitPerMinute: 0, checkedAt: CHECKED,
    evidenceUrl: 'https://www.ticketfairy.com/developers', tosNote: 'Commercial retention terms are pending review.' },
];

const METHODS: SourceMethod[] = ['api', 'ical', 'rss', 'sitemap', 'html_allowed', 'search_only', 'none'];
const STATUSES: SourceStatus[] = ['allowed', 'verify_only', 'restricted', 'blocked', 'unavailable'];

function now(): string { return new Date().toISOString(); }

function normalizeDomain(value: string): string {
  const domain = value.trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw new TypeError('A source domain looks like example.com.');
  return domain;
}

function mapSource(record: Record<string, unknown>): SourceRecord {
  return {
    id: String(record.id), domain: String(record.domain), platform: String(record.platform),
    method: record.method as SourceMethod, status: record.status as SourceStatus, tosNote: String(record.tos_note),
    evidenceUrl: record.evidence_url == null ? null : String(record.evidence_url), checkedAt: record.checked_at == null ? null : String(record.checked_at),
    rateLimitPerMinute: Number(record.rate_limit_per_minute), lastCrawledAt: record.last_crawled_at == null ? null : String(record.last_crawled_at),
  };
}

/** Add or replace a registry entry. Crawling needs a positive rate limit and a crawl method. */
export function saveSource(input: SourceSeed): SourceRecord {
  return withTransaction(() => writeSource(input));
}

/** saveSource without its own transaction: lookups seed the registry, and they may already be inside one. */
function writeSource(input: SourceSeed): SourceRecord {
  const domain = normalizeDomain(input.domain);
  if (!METHODS.includes(input.method)) throw new TypeError('Unknown source method.');
  if (!STATUSES.includes(input.status)) throw new TypeError('Unknown source status.');
  if (typeof input.tosNote !== 'string' || !input.tosNote.trim() || input.tosNote.length > 600) throw new TypeError('Every source needs a short terms note.');
  if (!Number.isSafeInteger(input.rateLimitPerMinute) || input.rateLimitPerMinute < 0) throw new TypeError('Rate limit must be a non-negative integer.');
  if (input.status === 'allowed' && (input.rateLimitPerMinute === 0 || input.method === 'none' || input.method === 'search_only')) {
    throw new TypeError('An allowed source needs a crawl method and a positive rate limit.');
  }
  if (input.evidenceUrl !== null && !/^https:\/\//.test(input.evidenceUrl)) throw new TypeError('Source evidence must be an HTTPS URL.');
  const timestamp = now();
  db().prepare(`INSERT INTO sources(id, domain, platform, method, status, tos_note, evidence_url, checked_at, rate_limit_per_minute, created_at, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(domain) DO UPDATE SET platform = excluded.platform, method = excluded.method, status = excluded.status, tos_note = excluded.tos_note,
        evidence_url = excluded.evidence_url, checked_at = excluded.checked_at, rate_limit_per_minute = excluded.rate_limit_per_minute, updated_at = excluded.updated_at`)
      .run(`source_${randomUUID()}`, domain, input.platform, input.method, input.status, input.tosNote, input.evidenceUrl, input.checkedAt, input.rateLimitPerMinute, timestamp, timestamp);
  return mapSource(db().prepare('SELECT * FROM sources WHERE domain = ?').get(domain) as Record<string, unknown>);
}

/** Insert the research seeds that are missing. Entries already present are left as they are. */
export function ensureSources(): void {
  const present = new Set((db().prepare('SELECT domain FROM sources').all() as Array<{ domain: string }>).map(item => item.domain));
  for (const seed of SOURCE_SEEDS) if (!present.has(seed.domain)) writeSource(seed);
}

export function listSources(): SourceRecord[] {
  ensureSources();
  return (db().prepare('SELECT * FROM sources ORDER BY domain').all() as Array<Record<string, unknown>>).map(mapSource);
}

/** The registry entry for a host: the most specific registered domain it belongs to. */
export function findSource(host: string): SourceRecord | null {
  ensureSources();
  const labels = host.toLowerCase().replace(/\.$/, '').split('.');
  for (let index = 0; index < labels.length - 1; index++) {
    const candidate = labels.slice(index).join('.');
    const record = db().prepare('SELECT * FROM sources WHERE domain = ?').get(candidate) as Record<string, unknown> | undefined;
    if (record) return mapSource(record);
  }
  return null;
}

/** May this URL be read for this purpose? Never throws; see assertSourceAccess. */
export function checkSourceAccess(rawUrl: string, purpose: SourcePurpose): SourceAccessDecision {
  let url: URL;
  try { url = new URL(rawUrl); } catch { return { allowed: false, purpose, host: null, source: null, reason: 'The source is not a valid URL.' }; }
  if (url.protocol !== 'https:') return { allowed: false, purpose, host: url.hostname || null, source: null, reason: 'Only HTTPS sources can be read.' };
  if (url.username || url.password) return { allowed: false, purpose, host: url.hostname, source: null, reason: 'Source URLs cannot carry credentials.' };
  const host = url.hostname.toLowerCase();
  const source = findSource(host);
  const decide = (allowed: boolean, reason: string): SourceAccessDecision => ({ allowed, purpose, host, source, reason });
  if (!source) {
    return purpose === 'verify'
      ? decide(true, `${host} is not in the registry; one page may be fetched to verify a fact.`)
      : decide(false, `${host} is not in the registry, so it cannot be crawled.`);
  }
  switch (source.status) {
    case 'blocked': return decide(false, `${source.platform} is blocked: ${source.tosNote}`);
    case 'unavailable': return decide(false, `${source.platform} has no supported access route: ${source.tosNote}`);
    case 'restricted': return decide(false, `${source.platform} needs authorization the app does not have: ${source.tosNote}`);
    case 'verify_only': return purpose === 'verify'
      ? decide(true, `${source.platform} pages may be fetched one at a time to verify facts.`)
      : decide(false, `${source.platform} may not be crawled: ${source.tosNote}`);
    case 'allowed': return decide(true, `${source.platform} may be read by ${source.method} at up to ${source.rateLimitPerMinute} requests per minute.`);
  }
}

export function assertSourceAccess(rawUrl: string, purpose: SourcePurpose): SourceAccessDecision {
  const decision = checkSourceAccess(rawUrl, purpose);
  if (!decision.allowed) throw new SourceRefused(decision);
  return decision;
}

/** Record a completed crawl of a registered source. */
export function recordCrawl(domain: string, at: string = now()): void {
  const updated = db().prepare('UPDATE sources SET last_crawled_at = ?, updated_at = ? WHERE domain = ?').run(at, now(), normalizeDomain(domain));
  if (!Number(updated.changes)) throw new TypeError('That source is not in the registry.');
}
