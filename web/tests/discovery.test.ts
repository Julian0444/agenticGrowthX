import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database } from '@growthx/storage';
import type { SaveClaimInput } from '../lib/contracts/discovery';
import { SOURCE_SEEDS, SourceRefused, assertSourceAccess, checkSourceAccess, ensureSources, findSource, listSources, recordCrawl, saveSource } from '../lib/server/discovery/sources';
import { canonicalUrl, listClaims, listDiscoveredEvents, saveClaim, upsertDiscoveredEvent } from '../lib/server/discovery/store';
import { WorkspaceNotFound, createGuestSession } from '../lib/server/workspace/repository';

const observedAt = '2027-01-05T10:00:00.000Z';

function setup(t: { after: (fn: () => void) => void }): string {
  const directory = mkdtempSync(join(tmpdir(), 'discovery-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  return createGuestSession().workspaceId;
}

function discovered(workspaceId: string, url = 'https://aiinfra.example.org/2027') {
  return upsertDiscoveredEvent(workspaceId, { url, title: 'AI Infra Summit 2027', startsOn: '2027-02-10', city: 'San Francisco', observedAt }).event;
}

// --- Source registry ----------------------------------------------------------

test('a blocked domain is refused for crawling and verification, including its subdomains', (t) => {
  setup(t);
  for (const url of ['https://partiful.com/e/abc123', 'https://www.partiful.com/explore', 'https://help.partiful.com/en-us/articles/1', 'https://10times.com/events/ai-summit']) {
    for (const purpose of ['crawl', 'verify'] as const) {
      const decision = checkSourceAccess(url, purpose);
      assert.equal(decision.allowed, false, `${url} ${purpose}`);
      assert.match(decision.reason, /is blocked/);
    }
  }
  assert.throws(() => assertSourceAccess('https://partiful.com/e/abc123', 'verify'), (error: unknown) => {
    assert.ok(error instanceof SourceRefused);
    assert.equal(error.decision.source?.platform, 'Partiful');
    return true;
  });
  // A lookalike domain is not Partiful.
  assert.equal(findSource('notpartiful.com'), null);
  assert.equal(checkSourceAccess('https://notpartiful.com/e/1', 'verify').allowed, true);
});

test('Eventbrite search is unavailable and restricted platforms need authorization', (t) => {
  setup(t);
  const eventbrite = checkSourceAccess('https://www.eventbrite.com/d/ca--san-francisco/ai/', 'crawl');
  assert.equal(eventbrite.allowed, false);
  assert.equal(eventbrite.source?.status, 'unavailable');
  assert.match(eventbrite.reason, /no supported access route/);
  assert.equal(checkSourceAccess('https://www.eventbrite.com/e/some-event-123', 'verify').allowed, false);
  const meetup = checkSourceAccess('https://www.meetup.com/sf-ai/events/1/', 'verify');
  assert.equal(meetup.allowed, false);
  assert.match(meetup.reason, /needs authorization/);
});

test('verify-only and unregistered hosts may be verified once but never crawled', (t) => {
  setup(t);
  assert.equal(checkSourceAccess('https://luma.com/wmrrdpcj', 'verify').allowed, true);
  assert.match(checkSourceAccess('https://luma.com/sf', 'crawl').reason, /may not be crawled/);
  assert.equal(checkSourceAccess('https://aiinfra.example.org/2027', 'verify').allowed, true);
  assert.match(checkSourceAccess('https://aiinfra.example.org/2027', 'crawl').reason, /not in the registry, so it cannot be crawled/);
  assert.match(checkSourceAccess('http://aiinfra.example.org/2027', 'verify').reason, /Only HTTPS/);
  assert.match(checkSourceAccess('https://user:pw@aiinfra.example.org/', 'verify').reason, /credentials/);
  assert.match(checkSourceAccess('not a url', 'verify').reason, /not a valid URL/);
});

test('an allowed source needs a crawl method and rate limit, and can then be crawled', (t) => {
  setup(t);
  assert.throws(() => saveSource({ domain: 'pycon.org', platform: 'PyCon', method: 'search_only', status: 'allowed', tosNote: 'Public schedule feed.', evidenceUrl: null, checkedAt: null, rateLimitPerMinute: 10 }), /crawl method/);
  assert.throws(() => saveSource({ domain: 'pycon.org', platform: 'PyCon', method: 'ical', status: 'allowed', tosNote: 'Public schedule feed.', evidenceUrl: null, checkedAt: null, rateLimitPerMinute: 0 }), /positive rate limit/);
  saveSource({ domain: 'pycon.org', platform: 'PyCon', method: 'ical', status: 'allowed', tosNote: 'Public schedule feed.', evidenceUrl: 'https://us.pycon.org/2027/', checkedAt: '2027-01-01', rateLimitPerMinute: 10 });
  assert.equal(checkSourceAccess('https://us.pycon.org/2027/schedule.ics', 'crawl').allowed, true);
  recordCrawl('pycon.org', observedAt);
  assert.equal(findSource('us.pycon.org')?.lastCrawledAt, observedAt);
  assert.throws(() => recordCrawl('unknown.example'), /not in the registry/);
});

test('the registry is seeded once from the platform-access research, with no source cleared for crawling', (t) => {
  setup(t);
  ensureSources();
  ensureSources();
  const sources = listSources();
  assert.equal(sources.length, SOURCE_SEEDS.length);
  assert.equal(sources.find(item => item.domain === 'partiful.com')?.status, 'blocked');
  assert.equal(sources.find(item => item.domain === 'eventbrite.com')?.status, 'unavailable');
  assert.deepEqual(sources.filter(item => item.status === 'allowed'), [], 'the research cleared no platform for automated crawling');
  const research = readFileSync(join(process.cwd(), '..', 'event-gtm-2026-09-28', 'batches', 'platform-access.json'), 'utf8');
  for (const seed of SOURCE_SEEDS) assert.ok(seed.evidenceUrl && research.includes(`"${seed.evidenceUrl}"`), `${seed.domain} evidence must come from the research`);
  // A later policy decision is not overwritten by reseeding.
  saveSource({ ...SOURCE_SEEDS.find(item => item.domain === 'meetup.com')!, status: 'blocked' });
  ensureSources();
  assert.equal(findSource('meetup.com')?.status, 'blocked');
});

// --- Discovered events and claims ------------------------------------------------

test('claims require an HTTPS source URL', (t) => {
  const workspaceId = setup(t);
  const event = discovered(workspaceId);
  const claim = (sourceUrl: unknown): SaveClaimInput => ({ subjectType: 'discovered_event', subjectId: event.id, field: 'startsOn', value: '2027-02-10', status: 'supported', sourceUrl: sourceUrl as string, observedAt });
  for (const sourceUrl of [undefined, null, '', '   ', 'aiinfra.example.org/2027', 'http://aiinfra.example.org/2027', 'javascript:alert(1)', 'ftp://aiinfra.example.org/x']) {
    assert.throws(() => saveClaim(workspaceId, claim(sourceUrl)), TypeError, `source ${String(sourceUrl)} must be refused`);
  }
  assert.deepEqual(listClaims(workspaceId, 'discovered_event', event.id), []);
  const saved = saveClaim(workspaceId, claim('https://aiinfra.example.org/2027?utm_source=newsletter#dates'));
  assert.equal(saved.sourceUrl, 'https://aiinfra.example.org/2027', 'tracking parameters and fragments are removed');
  // The database refuses a claim without an HTTPS source even if code is bypassed.
  assert.throws(() => database().prepare(`INSERT INTO claims(id, workspace_id, subject_type, subject_id, field, value, status, source_url, observed_at, created_at)
    VALUES('raw', ?, 'discovered_event', ?, 'city', 'SF', 'pending', 'http://insecure.example', ?, ?)`).run(workspaceId, event.id, observedAt, observedAt), /CHECK constraint/);
});

test('claims and events from a blocked source are refused', (t) => {
  const workspaceId = setup(t);
  const event = discovered(workspaceId);
  assert.throws(() => saveClaim(workspaceId, { subjectType: 'discovered_event', subjectId: event.id, field: 'city', value: 'San Francisco', status: 'pending', sourceUrl: 'https://partiful.com/e/abc', observedAt }), SourceRefused);
  assert.throws(() => upsertDiscoveredEvent(workspaceId, { url: 'https://partiful.com/e/abc', title: 'A party', observedAt }), SourceRefused);
  // Restricted or unavailable sources may still be cited as where a fact was seen.
  assert.equal(saveClaim(workspaceId, { subjectType: 'discovered_event', subjectId: event.id, field: 'city', value: 'San Francisco', status: 'pending', sourceUrl: 'https://www.eventbrite.com/e/ai-infra-123', observedAt }).status, 'pending');
});

test('claims are validated and scoped to the workspace and its events', (t) => {
  const workspaceId = setup(t);
  const other = createGuestSession().workspaceId;
  const event = discovered(workspaceId);
  const base: SaveClaimInput = { subjectType: 'discovered_event', subjectId: event.id, field: 'startsOn', value: '2027-02-10', status: 'supported', sourceUrl: 'https://aiinfra.example.org/2027', observedAt };
  assert.throws(() => saveClaim(workspaceId, { ...base, status: 'confirmed' as never }), /supported, pending or conflicting/);
  assert.throws(() => saveClaim(workspaceId, { ...base, field: 'Start Date' }), /short identifier/);
  assert.throws(() => saveClaim(workspaceId, { ...base, value: ' ' }), /non-empty/);
  assert.throws(() => saveClaim(workspaceId, { ...base, subjectId: 'disc_missing' }), WorkspaceNotFound);
  assert.throws(() => saveClaim(other, base), WorkspaceNotFound, 'another workspace cannot attach claims to this event');
  saveClaim(workspaceId, base);
  saveClaim(workspaceId, { ...base, value: '2027-02-17', status: 'conflicting', sourceUrl: 'https://news.example.com/ai-infra-dates' });
  assert.deepEqual(listClaims(workspaceId, 'discovered_event', event.id).map(item => [item.value, item.status]), [['2027-02-10', 'supported'], ['2027-02-17', 'conflicting']]);
});

test('discovered events are stored per workspace and keyed by their canonical page', (t) => {
  const workspaceId = setup(t);
  const first = upsertDiscoveredEvent(workspaceId, { url: 'https://AIInfra.example.org/2027?utm_campaign=x', title: 'AI Infra Summit 2027', startsOn: '2027-02-10', observedAt });
  const again = upsertDiscoveredEvent(workspaceId, { url: 'https://aiinfra.example.org/2027#venue', title: 'AI Infra Summit 2027', venue: 'Moscone West', observedAt });
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(again.event.id, first.event.id);
  assert.equal(again.event.startsOn, '2027-02-10', 'fields not given again are kept');
  assert.equal(again.event.venue, 'Moscone West');
  assert.equal(again.event.status, 'candidate');
  assert.equal(listDiscoveredEvents(workspaceId).length, 1);
  assert.deepEqual(listDiscoveredEvents(createGuestSession().workspaceId), []);
  assert.throws(() => upsertDiscoveredEvent(workspaceId, { url: 'https://x.example/e', title: 'Bad dates', startsOn: '2027-03-02', endsOn: '2027-03-01', observedAt }), /end before it starts/);
  assert.throws(() => upsertDiscoveredEvent(workspaceId, { url: 'https://x.example/e', title: 'Bad date', startsOn: 'March 2', observedAt }), /date like/);
  assert.equal(canonicalUrl('https://Example.com/a?ref=x&id=7#top'), 'https://example.com/a?id=7');
});
