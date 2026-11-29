import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, transaction } from '@growthx/storage';
import type { WorkspaceSnapshot } from '../lib/contracts/agent-workspace';
import type { DiscoveredEventView } from '../lib/contracts/discovery';
import { discoveredMapEvents } from '../components/taste/live-map-events';
import { extractEvent } from '../lib/server/discovery/extract';
import { recordObservation } from '../lib/server/discovery/store';
import { discoveredEventPoint, isOnlineDiscoveredEvent } from '../lib/map/event-points';
import { createGuestSession, discoveredEventViews, readWorkspaceSnapshot } from '../lib/server/workspace/repository';

const view = (overrides: Partial<DiscoveredEventView>): DiscoveredEventView => ({
  id: 'disc_1', catalogEditionId: null, title: 'AI Infra Summit 2027', startsOn: '2027-02-10', endsOn: '2027-02-11', city: 'San Francisco', country: 'US', venue: 'Moscone West',
  organizer: null, url: 'https://aiinfra.example.org/2027', status: 'candidate', firstSeenAt: '2026-09-28T12:00:00.000Z', lastVerifiedAt: null,
  createdAt: '2026-09-28T12:00:00.000Z', updatedAt: '2026-09-28T12:00:00.000Z',
  details: { description: null, imageUrl: null, price: null, attendanceMode: null, registrationUrl: null, topics: null, audienceSize: null, sponsorTiers: [] },
  sources: [{ url: 'https://aiinfra.example.org/2027', host: 'aiinfra.example.org' }], claimCounts: { supported: 0, pending: 8, conflicting: 0 }, conflictingFields: [], ...overrides,
});

test('a discovered event gets a city-level point only, labeled approximate', () => {
  const point = discoveredEventPoint({ city: 'San Francisco, CA', venue: 'Moscone West' });
  assert.deepEqual(point?.coordinates, [-122.4194, 37.7749], 'the city center, not a guessed venue');
  assert.equal(point?.approximate, true);
  assert.match(point!.precisionLabel, /City-level location \(San Francisco\) · approximate, not the venue/);
  assert.equal(discoveredEventPoint({ city: 'london', venue: null })?.coordinates[0], -0.1276, 'case-insensitive city match');
});

test('online events, unknown cities and missing locations get no point', () => {
  assert.equal(discoveredEventPoint({ city: 'Online', venue: null }), null);
  assert.equal(discoveredEventPoint({ city: 'San Francisco', venue: 'Virtual (Zoom)' }), null, 'a virtual venue wins over a city');
  assert.equal(isOnlineDiscoveredEvent({ city: null, venue: 'Livestream' }), true);
  assert.equal(discoveredEventPoint({ city: 'Lisbon', venue: 'FIL' }), null, 'no coordinates are invented for a city the map does not know');
  assert.equal(discoveredEventPoint({ city: null, venue: 'Moscone West' }), null);
});

test('map entries merge with the plan: planned editions are not shown twice, and each says it is unverified', () => {
  const workspace = {
    opportunities: [{ id: 'opp', catalogEventId: 'evt_planned', title: 'Planned', state: 'planned', action: 'sponsor', fit: 70, rationale: '', evidenceIds: [], createdAt: '', updatedAt: '' }],
    drafts: [], latestBrief: null,
    discoveredEvents: [
      view({ id: 'sf' }),
      view({ id: 'planned', catalogEditionId: 'evt_planned' }),
      view({ id: 'online', city: 'Online', venue: null }),
      view({ id: 'london', city: 'London', country: 'GB' }),
      view({ id: 'lisbon', city: 'Lisbon' }),
    ],
  } as unknown as WorkspaceSnapshot;
  const entries = discoveredMapEvents(workspace, 'San Francisco');
  assert.deepEqual(entries.map(item => item.id), ['sf', 'london']);
  assert.deepEqual(entries.map(item => item.region), ['sf', 'world']);
  assert.ok(entries.every(item => item.source === 'web' && /approximate/.test(item.locationNote) && /not yet verified/.test(item.reason)));
  assert.equal(entries[0].image, '', 'no stock photo stands in for an unknown event');
});

test('the workspace snapshot lists discovered events with their sources and agreement', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'discovered-map-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  const workspaceId = createGuestSession().workspaceId;
  const page = (date: string) => `<script type="application/ld+json">{"@type":"Event","name":"Data Infra Day","startDate":"${date}","location":{"@type":"Place","name":"Pier 27","address":{"addressLocality":"San Francisco","addressCountry":"US"}}}</script>`;
  const record = (url: string, date: string) => transaction(() => recordObservation(workspaceId, { extraction: extractEvent(page(date), url), observedAt: '2026-09-28T12:00:00.000Z', catalogEditionId: null, similarEventId: null }));
  const first = record('https://datainfra.example.org/', '2026-11-05');
  transaction(() => recordObservation(workspaceId, { extraction: extractEvent(page('2026-11-12'), 'https://news.example.com/data-infra-day'), observedAt: '2026-09-29T12:00:00.000Z', catalogEditionId: null, similarEventId: first.event.id }));

  const [event] = discoveredEventViews(workspaceId);
  assert.equal(event.title, 'Data Infra Day');
  assert.deepEqual(event.sources.map(source => source.host).sort(), ['datainfra.example.org', 'news.example.com']);
  assert.ok(event.claimCounts.conflicting >= 2);
  assert.ok(event.conflictingFields.includes('startsOn'));
  assert.deepEqual(readWorkspaceSnapshot(workspaceId).discoveredEvents?.map(item => item.id), [event.id]);
});
