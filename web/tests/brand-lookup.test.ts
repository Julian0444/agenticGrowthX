import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase } from '@growthx/storage';
import type { EventDraftFields } from '../lib/contracts/agent-workspace';
import { GET as getBrand, POST as postBrand } from '../app/api/brand/route';
import { POST as postEventDesign } from '../app/api/event-design/route';
import { createDraft, createGuestSession, createOpportunity } from '../lib/server/workspace/repository';
import { DEMO_SESSION_COOKIE } from '../lib/server/workspace/session';

// Brand look-up (logo and colors) needs a Taste key. Without one it is off:
// routes answer calmly instead of failing, and nothing else depends on it.

const draftFields: EventDraftFields = {
  title: 'Private workshop', description: 'A practical workshop.', audience: 'Developer teams', format: 'Workshop',
  agenda: 'Welcome; build; close.', host: 'Acme', cta: 'Request details.', date: '', timezone: '', location: '',
  productionBrief: 'Private and unconfirmed.', sourceRefs: [],
};

function withoutTasteKey(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'brand-lookup-'));
  const previous = { path: process.env.EVENT_GTM_WORKSPACE_PATH, key: process.env.TASTE_API_KEY };
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  delete process.env.TASTE_API_KEY;
  t.after(() => {
    closeDatabase();
    if (previous.path === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH; else process.env.EVENT_GTM_WORKSPACE_PATH = previous.path;
    if (previous.key !== undefined) process.env.TASTE_API_KEY = previous.key;
    rmSync(directory, { recursive: true, force: true });
  });
  return createGuestSession();
}

function post(path: string, token: string, body: unknown): Request {
  return new Request(`http://localhost:3010${path}`, { method: 'POST', headers: { cookie: `${DEMO_SESSION_COOKIE}=${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

test('with no Taste key, sending a website answers "off" instead of an error', async (t) => {
  const session = withoutTasteKey(t);
  const status = await getBrand(new Request('http://localhost:3010/api/brand', { headers: { cookie: `${DEMO_SESSION_COOKIE}=${session.token}` } }));
  assert.deepEqual(await status.json(), { configured: false, brand: null });
  const response = await postBrand(post('/api/brand', session.token, { website: 'acme.example' }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { configured: false, brand: null });
});

test('an empty or unusable website gets a plain message, not a parser error', async (t) => {
  const session = withoutTasteKey(t);
  for (const website of ['', '   ', 'not a website', 'http://']) {
    const response = await postBrand(post('/api/brand', session.token, { website }));
    assert.equal(response.status, 400, JSON.stringify(website));
    const { error } = await response.json() as { error: string };
    assert.doesNotMatch(error, /Invalid URL/);
    assert.match(error, /Enter a company website\.|Use a public HTTPS company website\./, JSON.stringify(website));
  }
  const missing = await postBrand(post('/api/brand', session.token, {}));
  assert.equal(missing.status, 400);
  assert.equal((await missing.json() as { error: string }).error, 'Enter a company website.');
});

test('with no Taste key, the design button says brand look-up is not configured', async (t) => {
  const session = withoutTasteKey(t);
  const opportunity = createOpportunity(session.workspaceId, { title: 'Private workshop', action: 'host', state: 'proposal', rationale: 'An owned event.', evidenceIds: ['brief:1'] });
  createDraft(session.workspaceId, opportunity.id, draftFields, 'producer');
  const response = await postEventDesign(post('/api/event-design', session.token, { opportunityId: opportunity.id, draft: draftFields }));
  assert.equal(response.status, 409);
  const { error } = await response.json() as { error: string };
  assert.match(error, /Brand look-up is not configured on this server/);
  assert.doesNotMatch(error, /still being prepared/, 'nothing is on its way');
});
