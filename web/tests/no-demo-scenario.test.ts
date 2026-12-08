import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import type { WorkspaceSnapshot } from '../lib/contracts/agent-workspace';
import { liveMapEvents } from '../components/taste/live-map-events';
import { DEFAULT_BRIEF, upcomingWindow, windowHasPassed } from '../lib/contracts/event-brief';
import { brandForWebsite, websiteHost, type CompanyBrand } from '../lib/contracts/company-brand';

// The app always starts from a new brief: there is no prepared demo, no example
// plan and no fixed company content. Guest sessions and event previews stay.

const ROOT = process.cwd();
const exists = (path: string) => existsSync(join(ROOT, path));

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap(name => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return name === 'generated' ? [] : sources(path);
    return /\.(tsx?|css|json|html)$/.test(name) ? [path] : [];
  });
}

test('the prepared demo page, its routes and its data are gone', () => {
  for (const path of ['app/demo', 'app/api/demo/plan', 'app/api/taste-plan', 'lib/demo', 'lib/server/prepared-demo.ts', 'lib/client/workspace-request.ts', 'public/taste']) {
    assert.equal(exists(path), false, `${path} should not exist`);
  }
  assert.ok(exists('app/api/demo/session/route.ts'), 'every visitor still gets a guest session here');
  assert.ok(exists('app/preview/[id]/page.tsx'), 'event previews stay');
});

test('no screen or route links to a demo or loads a prepared plan', () => {
  const forbidden = /href="\/demo"|\/api\/demo\/plan|\/api\/taste-plan|preparedDemo|prepared-demo|research:taste:|prepared:taste:/;
  for (const directory of ['app', 'components', 'lib', 'cloudflare']) {
    for (const file of sources(join(ROOT, directory))) {
      assert.doesNotMatch(readFileSync(file, 'utf8'), forbidden, relative(ROOT, file));
    }
  }
});

test('a new brief starts empty, in a planning window that has not passed', () => {
  assert.equal(DEFAULT_BRIEF.website, '');
  assert.equal(DEFAULT_BRIEF.audience, '');
  assert.deepEqual(upcomingWindow(new Date(2026, 11, 8)), { from: '2026-12-08', to: '2027-02-06' });
});

test('a map pin carries the title of the plan it belongs to', () => {
  const workspace = {
    opportunities: [{ id: 'opp_host', catalogEventId: null, title: 'Founders dinner', state: 'proposal', action: 'host', fit: null, rationale: 'A small room for honest feedback.', evidenceIds: [], createdAt: '', updatedAt: '' }],
    drafts: [], discoveredEvents: [], latestBrief: { geography: 'Austin first; worldwide alternatives when relevant' },
  } as unknown as WorkspaceSnapshot;
  const [pin] = liveMapEvents(workspace, 'Austin');
  assert.equal(pin.title, 'Founders dinner');
  assert.equal(pin.shortTitle, 'Founders dinner', 'the cover falls back to the event title, not to example copy');
  assert.equal(pin.kind, 'host');
  assert.deepEqual(pin.coordinates, [-97.7431, 30.2672], 'placed at the brief city until a venue is chosen');
  assert.match(pin.locationNote, /Proposed city only/);
  const found = { id: 'opp_found', catalogEventId: 'evt_1', title: 'Infra Summit', state: 'needs_review', action: 'sponsor', fit: null, rationale: '', evidenceIds: ['evt_1'], createdAt: '', updatedAt: '', event: { city: 'Austin', startDate: '2027-03-01', location: { longitude: null, latitude: null, precision: null } } };
  const [, catalogPin] = liveMapEvents({ ...workspace, opportunities: [...workspace.opportunities, found] } as unknown as WorkspaceSnapshot, 'Austin');
  assert.match(catalogPin.locationNote, /catalog records no exact location/, 'a found event is not described as a proposal');
});

test('no Taste logo or Taste Labs copy is bundled with the app', () => {
  // The Taste API host (api.tastelabs.com) is the brand look-up integration, not company content.
  const forbidden = /taste_Logo|Taste Labs|(?<!api\.)tastelabs\.com|Design with Taste/i;
  for (const directory of ['app', 'components', 'lib', 'cloudflare', 'public']) {
    for (const file of sources(join(ROOT, directory))) {
      assert.doesNotMatch(readFileSync(file, 'utf8'), forbidden, relative(ROOT, file));
    }
  }
});

test('a brand is shown only for the website it was read from', () => {
  const brand = { sourceUrl: 'https://www.acme.dev/', name: 'Acme', logoUrl: 'https://acme.dev/logo.svg' } as CompanyBrand;
  assert.equal(brandForWebsite(brand, 'acme.dev'), brand);
  assert.equal(brandForWebsite(brand, 'https://ACME.dev/pricing'), brand);
  assert.equal(brandForWebsite(brand, 'other.io'), null, "another company's logo never stands in");
  assert.equal(brandForWebsite(brand, ''), null);
  assert.equal(brandForWebsite(null, 'acme.dev'), null);
  assert.equal(websiteHost('www.example.com'), 'example.com');
  assert.equal(websiteHost(''), '', 'no website means a text fallback, not a default logo');
});

test('a saved planning window that has ended is flagged, and only a window that has ended', () => {
  const today = new Date(2026, 11, 8);
  assert.equal(windowHasPassed({ to: '2026-11-30' }, today), true, 'the window ended last month');
  assert.equal(windowHasPassed({ to: '2026-12-07' }, today), true);
  assert.equal(windowHasPassed({ to: '2026-12-08' }, today), false, 'a window that ends today is still open');
  assert.equal(windowHasPassed({ to: '2027-02-06' }, today), false);
  assert.equal(windowHasPassed({ to: '' }, today), false, 'an unset date is not a passed date');
});
