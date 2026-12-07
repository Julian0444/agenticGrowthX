import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { readExecution, requestApproval } from '../lib/server/approvals/store';
import { courseModeEnabled } from '../lib/server/course-mode';
import { decideFromRequest, providersFor } from '../lib/server/executor/api';
import { addOutboundDraft, openThread, saveContact } from '../lib/server/outreach/store';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { createGuestSession, createProject, saveBrief } from '../lib/server/workspace/repository';

// Course mode keeps sending and publishing out of the course version: with it on,
// no key or setting can make the executor reach a real inbox or calendar.

const LIVE_KEYS = {
  NODE_ENV: 'production',
  EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_live_key', EMAIL_FROM: 'outreach@acme.example',
  LUMA_API_KEY: 'luma_live_key',
  GOOGLE_OAUTH_CLIENT_ID: 'client', GOOGLE_OAUTH_CLIENT_SECRET: 'secret', APP_BASE_URL: 'https://app.growthx.example',
};

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'course-mode-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const workspaceId = createGuestSession().workspaceId;
  saveBrief(workspaceId, { company: 'Acme', website: 'https://acme.example', objective: 'partnerships', audience: 'Platform leads', topics: 'AI', geography: 'San Francisco', from: '', to: '', budget: '', currency: 'USD', constraints: '' } as ResearchBrief, 0);
  const project = createProject(workspaceId, { playbookId: 'sponsor-v4', goal: 'Sponsor AI infra events', budget: { amount: 15000, currency: 'USD' } });
  const contact = saveContact(workspaceId, { organization: 'AI Infra Summit', kind: 'role_inbox', sourceUrl: 'https://aiinfra.example.org/sponsor', consentBasis: 'published_for_contact', channels: [{ channel: 'email', address: 'sponsors@aiinfra.example.org' }] });
  const thread = openThread(workspaceId, { contactId: contact.id, channelId: contact.channels[0].id, subject: 'Sponsoring AI Infra Summit 2027', projectId: project.id });
  return { workspaceId, projectId: project.id, threadId: thread.id };
}

test('course mode is on unless GROWTHX_COURSE_MODE is exactly "false"', () => {
  assert.equal(courseModeEnabled({}), true, 'on by default');
  for (const value of ['true', '1', '', 'off', 'no']) assert.equal(courseModeEnabled({ GROWTHX_COURSE_MODE: value }), true, value);
  for (const value of ['false', 'FALSE', ' false ']) assert.equal(courseModeEnabled({ GROWTHX_COURSE_MODE: value }), false, value);
});

test('in course mode every executor provider is simulated, whatever keys are configured', (t) => {
  const { workspaceId } = setup(t);
  const providers = providersFor(workspaceId, LIVE_KEYS);
  assert.equal(providers.email?.name, 'fake');
  assert.equal(providers.luma?.name, 'fake-luma');
  assert.equal(providers.social?.name, 'copy-ready');
});

test('with course mode off, the configured live providers are used as before', (t) => {
  const { workspaceId } = setup(t);
  const providers = providersFor(workspaceId, { ...LIVE_KEYS, GROWTHX_COURSE_MODE: 'false' });
  assert.equal(providers.email?.name, 'resend');
  assert.equal(providers.luma?.name, 'luma');
});

test('an approved email in course mode runs end to end as simulated and makes no network call', async (t) => {
  const { workspaceId, projectId, threadId } = setup(t);
  const realFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (input: URL | RequestInfo) => { fetched.push(String(input)); throw new Error('network is not allowed in course mode'); }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const message = addOutboundDraft(workspaceId, { threadId, body: 'Could you share the 2027 sponsorship prospectus?' });
  const approval = requestApproval(workspaceId, {
    kind: 'send_email', payload: { messageId: message.id, to: message.toAddress, subject: message.subject, body: message.body },
    summary: 'First email to AI Infra Summit sponsorships', recipient: message.toAddress, channel: 'email', account: 'outreach@acme.example',
    requestedBy: 'partnerships', projectId,
  });
  const result = await decideFromRequest(workspaceId, approval.id, { decision: 'approved' }, 'guest:user_1', providersFor(workspaceId, LIVE_KEYS));
  assert.equal(result.execution?.outcome, 'executed');
  assert.equal(readExecution(workspaceId, approval.id)?.simulated, true, 'recorded as simulated');
  assert.deepEqual(fetched, [], 'nothing left the machine');
});
