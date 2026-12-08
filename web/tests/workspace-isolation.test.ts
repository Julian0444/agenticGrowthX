import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import type { EventDraftFields, WorkspaceSnapshot } from '../lib/contracts/agent-workspace';
import { GET as getWorkspace } from '../app/api/workspace/route';
import { GET as getRunRoute } from '../app/api/runs/[id]/route';
import { PATCH as patchDraft } from '../app/api/drafts/[id]/route';
import { POST as postDemoSession } from '../app/api/demo/session/route';
import { POST as postDemoLogin } from '../app/api/auth/demo-login/route';
import {
  createDraft,
  createGuestSession,
  createOpportunity,
  createRun,
  resolveSession,
  saveBrief,
  signInWithDemoEmail,
} from '../lib/server/workspace/repository';
import { DEMO_SESSION_COOKIE, crossOrigin } from '../lib/server/workspace/session';
import { searchEvents } from '../lib/server/dataset-repository';

const brief: ResearchBrief = {
  company: 'Acme', website: 'https://acme.example', objective: 'partnerships', audience: 'Developer teams',
  topics: 'AI infrastructure', geography: 'San Francisco', from: '2026-10-01', to: '2026-12-31',
  budget: '2000', currency: 'USD', constraints: '',
};

const draftFields: EventDraftFields = {
  title: 'Private workshop', description: 'A practical workshop.', audience: 'Developer teams', format: 'Workshop',
  agenda: 'Welcome; build; close.', host: 'Acme', cta: 'Request details.', date: '', timezone: '', location: '',
  productionBrief: 'Private and unconfirmed.', sourceRefs: [],
};

function useTemporaryDatabase(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-isolation-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
}

function request(path: string, token?: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (token) headers.set('cookie', `${DEMO_SESSION_COOKIE}=${token}`);
  return new Request(`http://localhost:3010${path}`, { ...init, headers });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

/** A user with a brief, an opportunity, a run and a draft in their own workspace. */
function seededUser(email: string) {
  const session = signInWithDemoEmail(email);
  saveBrief(session.workspaceId, brief, 0);
  const opportunity = createOpportunity(session.workspaceId, { title: `${email} opportunity`, rationale: 'Private to this user.' });
  const { run } = createRun(session.workspaceId, { opportunityId: opportunity.id, idempotencyKey: `run-${email}` });
  const draft = createDraft(session.workspaceId, opportunity.id, draftFields, 'user');
  return { session, opportunity, run, draft };
}

test("user A cannot read user B's workspace snapshot, runs or drafts", async (t) => {
  useTemporaryDatabase(t);
  const a = seededUser('a@example.com');
  const b = seededUser('b@example.com');
  assert.notEqual(a.session.workspaceId, b.session.workspaceId);

  const snapshotResponse = await getWorkspace(request('/api/workspace', a.session.token));
  assert.equal(snapshotResponse.status, 200);
  const snapshot = await snapshotResponse.json() as WorkspaceSnapshot;
  assert.equal(snapshot.workspaceId, a.session.workspaceId);
  assert.ok(snapshot.opportunities.some(item => item.id === a.opportunity.id));
  assert.ok(!snapshot.opportunities.some(item => item.id === b.opportunity.id));
  assert.ok(!snapshot.runs.some(item => item.id === b.run.id));
  assert.ok(!snapshot.drafts.some(item => item.id === b.draft.id));

  assert.equal((await getRunRoute(request(`/api/runs/${b.run.id}`, a.session.token), params(b.run.id))).status, 404);
  assert.equal((await getRunRoute(request(`/api/runs/${a.run.id}`, a.session.token), params(a.run.id))).status, 200);

  const patch = (token: string) => request(`/api/drafts/${b.draft.id}`, token, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expectedVersion: 1, fields: { ...draftFields, title: 'Overwritten by A' } }),
  });
  assert.equal((await patchDraft(patch(a.session.token), params(b.draft.id))).status, 404);
  assert.equal((await patchDraft(patch(b.session.token), params(b.draft.id))).status, 200);
});

test('requests without a valid session are rejected', async (t) => {
  useTemporaryDatabase(t);
  assert.equal((await getWorkspace(request('/api/workspace'))).status, 401);
  assert.equal((await getWorkspace(request('/api/workspace', 'x'.repeat(43)))).status, 401);
});

test('each guest gets a private workspace, and the session route reuses a valid session', async (t) => {
  useTemporaryDatabase(t);
  const first = createGuestSession();
  const second = createGuestSession();
  assert.notEqual(first.workspaceId, second.workspaceId);

  const reused = await postDemoSession(request('/api/demo/session', first.token, { method: 'POST' }));
  assert.equal(reused.status, 200);
  assert.equal(reused.headers.get('set-cookie'), null, 'a valid session is kept, not replaced');

  const fresh = await postDemoSession(request('/api/demo/session', undefined, { method: 'POST' }));
  assert.match(fresh.headers.get('set-cookie') ?? '', new RegExp(`^${DEMO_SESSION_COOKIE}=`));
});

test('demo email sign-in returns the same workspace and claims the guest workspace on first use', async (t) => {
  useTemporaryDatabase(t);
  const guest = createGuestSession();
  const claimed = signInWithDemoEmail('  Founder@Example.com ', guest.token);
  assert.equal(claimed.workspaceId, guest.workspaceId, 'a new email keeps the guest work');
  assert.equal(claimed.loginMethod, 'demo_email');
  assert.equal(resolveSession(guest.token), null, 'the guest token is replaced');
  assert.equal(resolveSession(claimed.token)?.email, 'founder@example.com');

  const again = signInWithDemoEmail('founder@example.com');
  assert.equal(again.workspaceId, claimed.workspaceId);

  const otherGuest = createGuestSession();
  const existing = signInWithDemoEmail('founder@example.com', otherGuest.token);
  assert.equal(existing.workspaceId, claimed.workspaceId, 'a known email does not absorb another guest workspace');

  assert.throws(() => signInWithDemoEmail('not-an-email'), /valid email/);
});

test('the demo login route sets a session cookie and labels the login as unverified', async (t) => {
  useTemporaryDatabase(t);
  const response = await postDemoLogin(request('/api/auth/demo-login', undefined, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'host@example.com' }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json().then(body => ({ loginMethod: body.loginMethod, verified: body.verified })), { loginMethod: 'demo_email', verified: false });
  assert.match(response.headers.get('set-cookie') ?? '', /HttpOnly/i);

  const invalid = await postDemoLogin(request('/api/auth/demo-login', undefined, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'nope' }),
  }));
  assert.equal(invalid.status, 400);
});

test('writes from the page the browser opened are same-origin, and other sites are refused', async (t) => {
  useTemporaryDatabase(t);
  // next dev reports request.url as localhost even when the page is open on 127.0.0.1.
  const from = (origin: string | null, host = '127.0.0.1:3010') => request('/api/auth/demo-login', undefined, {
    method: 'POST', headers: { host, 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify({ email: 'host@example.com' }),
  });
  assert.equal(crossOrigin(from(null)), false);
  assert.equal(crossOrigin(from('http://localhost:3010', 'localhost:3010')), false);
  assert.equal(crossOrigin(from('http://127.0.0.1:3010')), false);
  assert.equal(crossOrigin(from('https://evil.example')), true);
  assert.equal(crossOrigin(from('http://127.0.0.1:4000')), true);
  assert.equal(crossOrigin(from('not a url')), true);
  assert.equal((await postDemoLogin(from('http://127.0.0.1:3010'))).status, 200);
  assert.equal((await postDemoLogin(from('https://evil.example'))).status, 403);
});

test('the workspace shows what the catalog records for a saved event, and nothing for an owned one', async (t) => {
  useTemporaryDatabase(t);
  const session = createGuestSession();
  saveBrief(session.workspaceId, brief, 0);
  const [listed] = searchEvents({ q: '', from: '', to: '', country: '', city: '', scope: 'upcoming', sector: 'tech', page: 1, pageSize: 1 }, new Date('2026-09-28T12:00:00.000Z')).events;
  createOpportunity(session.workspaceId, { title: listed.title, action: 'sponsor', catalogEventId: listed.id, state: 'needs_review', rationale: 'Found in the catalog.', evidenceIds: ['evidence'] });
  createOpportunity(session.workspaceId, { title: 'Owned workshop', action: 'host', state: 'proposal', rationale: 'An owned event.', evidenceIds: ['brief:1'] });
  const response = await getWorkspace(request('/api/workspace', session.token));
  const snapshot = await response.json() as WorkspaceSnapshot;
  const found = snapshot.opportunities.find(item => item.catalogEventId === listed.id)!;
  assert.equal(found.event?.title, listed.title);
  assert.equal(found.event?.startDate, listed.startDate, 'the date the catalog records is shown, not "unknown"');
  assert.equal(snapshot.opportunities.find(item => item.action === 'host')?.event, null, 'an owned concept has no catalog record');
});
