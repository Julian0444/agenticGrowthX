import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { metricFromEmailEvent, metricsFromHubspotMeetings, metricsFromLumaGuests } from '../lib/server/analytics/adapters/sources';
import { readUtm, tagLinksInText, tagUrl, utmFor } from '../lib/server/analytics/adapters/utm';
import { HUBSPOT_MEETINGS_SEARCH_URL, hubspotMeetingsConnector, LUMA_GUESTS_URL, lumaGuestsConnector } from '../lib/server/analytics/connectors';
import { ingestWorkspaceMetrics } from '../lib/server/analytics/ingest';
import { listMetrics, metricTotals } from '../lib/server/analytics/metrics';
import { decideApproval, requestApproval } from '../lib/server/approvals/store';
import { executeApproval } from '../lib/server/executor/executor';
import { FakeEmailProvider } from '../lib/server/executor/providers/fake';
import { handleInboundEmail } from '../lib/server/outreach/inbound-webhook';
import { receiveReply } from '../lib/server/outreach/inbox';
import { addOutboundDraft, openThread, saveContact } from '../lib/server/outreach/store';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { createGuestSession, createOpportunity, createProject, saveBrief } from '../lib/server/workspace/repository';

// Recorded provider payloads (trimmed; personal fields kept to show they are not stored).
const LUMA_PAGE_1 = {
  entries: [
    { api_id: 'gst-1', guest: { api_id: 'gst-1', approval_status: 'approved', registered_at: '2026-10-25T17:03:00.000Z', checked_in_at: '2026-11-21T02:41:00.000Z', email: 'ana@example.org', name: 'Ana' } },
    { api_id: 'gst-2', guest: { api_id: 'gst-2', approval_status: 'pending_approval', registered_at: '2026-10-26T09:00:00.000Z', checked_in_at: null, email: 'ben@example.org' } },
  ],
  has_more: true, next_cursor: 'cur-2',
};
const LUMA_PAGE_2 = {
  entries: [
    { guest: { api_id: 'gst-3', approval_status: 'approved', registered_at: '2026-11-02T20:15:00.000Z', checked_in_at: null, email: 'cy@example.org' } },
    { guest: { api_id: 'gst-4', approval_status: 'declined', registered_at: '2026-11-03T08:00:00.000Z' } },
  ],
  has_more: false, next_cursor: null,
};
const HUBSPOT_PAGE = {
  results: [
    { id: '901', properties: { hs_meeting_start_time: '2026-11-25T18:00:00Z', hs_meeting_outcome: 'COMPLETED' } },
    { id: '902', properties: { hs_meeting_start_time: '2026-11-26T18:00:00Z', hs_meeting_outcome: 'SCHEDULED' } },
    { id: '903', properties: { hs_meeting_start_time: '2026-11-27T18:00:00Z', hs_meeting_outcome: 'CANCELED' } },
    { id: '904', properties: {} },
  ],
};

// --- Adapters (pure) ----------------------------------------------------------------

test('UTM tags are deterministic per asset and preserve other link parameters', () => {
  const params = utmFor({ campaignId: 'campaign_1b4e28ba-2fa1', campaignName: 'Builders Dinner Launch!', channel: 'linkedin', purpose: 'last_call' });
  assert.deepEqual(params, { utm_source: 'linkedin', utm_medium: 'social', utm_campaign: 'builders-dinner-launch-1b4e28', utm_content: 'last-call' });
  assert.deepEqual(utmFor({ campaignId: 'campaign_x', campaignName: 'A', channel: 'email', purpose: 'announce' }).utm_medium, 'email');
  assert.equal(tagUrl('https://luma.com/builders?ref=home&utm_source=old', params), 'https://luma.com/builders?ref=home&utm_source=linkedin&utm_medium=social&utm_campaign=builders-dinner-launch-1b4e28&utm_content=last-call');
  assert.equal(tagUrl('mailto:hi@acme.example', params), 'mailto:hi@acme.example');
  const text = tagLinksInText('RSVP at https://luma.com/builders. Or https://acme.example/dinner, today!', params);
  assert.match(text, /^RSVP at https:\/\/luma\.com\/builders\?utm_source=linkedin[^ ]*content=last-call\. Or https:\/\/acme\.example\/dinner\?utm_source=linkedin[^ ,]*, today!$/);
  assert.deepEqual(readUtm('https://luma.com/builders?utm_source=x&utm_content=day-of'), { utm_source: 'x', utm_content: 'day-of' });
});

test('Luma guests become registrations and check-ins, with no personal data', () => {
  const metrics = [...metricsFromLumaGuests(LUMA_PAGE_1, 'evt-1'), ...metricsFromLumaGuests(LUMA_PAGE_2, 'evt-1')];
  assert.deepEqual(metrics.map(item => [item.metric, item.sourceRef]), [['registration', 'evt-1:gst-1'], ['attendance', 'evt-1:gst-1'], ['registration', 'evt-1:gst-3']]);
  assert.ok(!JSON.stringify(metrics).includes('@example.org') && !JSON.stringify(metrics).includes('Ana'));
  assert.deepEqual(metricsFromLumaGuests({ nothing: true }, 'evt-1'), []);
});

test('email engagement events and HubSpot meetings map to metrics; cancelled meetings do not count', () => {
  const opened = metricFromEmailEvent({ type: 'email.opened', created_at: '2026-10-02T17:00:00Z', data: { email_id: 're_123' } }, 'msg_a');
  assert.deepEqual(opened && [opened.metric, opened.sourceRef, opened.metadata?.emailId], ['open', 'msg_a', 're_123']);
  const clicked = metricFromEmailEvent({ type: 'email.clicked', data: { email_id: 're_123', click: { link: 'https://luma.com/b?utm_source=newsletter' } } }, 'msg_b');
  assert.deepEqual(clicked?.metadata?.utm, { utm_source: 'newsletter' });
  assert.equal(metricFromEmailEvent({ type: 'email.received', data: {} }, 'msg_c'), null);
  assert.deepEqual(metricsFromHubspotMeetings(HUBSPOT_PAGE).map(item => [item.sourceRef, item.metadata?.outcome]), [['901', 'COMPLETED'], ['902', 'SCHEDULED']]);
});

// --- Ingestion ----------------------------------------------------------------------

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'metrics-'));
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
  saveBrief(workspaceId, { company: 'Acme', website: 'https://acme.example', objective: 'awareness', audience: 'AI engineers', topics: 'AI', geography: '', from: '', to: '', budget: '', currency: 'USD', constraints: '' } as ResearchBrief, 0);
  const project = createProject(workspaceId, { playbookId: 'host-v5', goal: 'Host a builders dinner', budget: { amount: 8000, currency: 'USD' } });
  const opportunity = createOpportunity(workspaceId, { title: 'Builders Dinner', action: 'host', state: 'planned', rationale: 'Owned event.', evidenceIds: ['brief:1'] });
  return { workspaceId, project, opportunity };
}

test('ingestion records replies, spend, Luma guests (paged) and meetings once each', async (t) => {
  const { workspaceId, project, opportunity } = setup(t);
  // A real (non-simulated) publish to Luma, a paid approval, and one reply.
  const contact = saveContact(workspaceId, { organization: 'Pier 27', kind: 'role_inbox', sourceUrl: 'https://pier27.example.org/events', consentBasis: 'published_for_contact', channels: [{ channel: 'email', address: 'events@pier27.example.org' }] });
  const thread = openThread(workspaceId, { contactId: contact.id, channelId: contact.channels[0].id, subject: 'Venue', projectId: project.id, opportunityId: opportunity.id });
  receiveReply(workspaceId, { threadId: thread.id, fromAddress: 'events@pier27.example.org', subject: 'Re: Venue', body: 'Yes, we can host you.', provider: 'fake', providerMessageId: '<r1@pier27>', receivedAt: '2026-10-03T09:00:00Z' });
  const now = new Date();
  const publish = requestApproval(workspaceId, { kind: 'publish_event', payload: { opportunityId: opportunity.id }, summary: 'Publish', channel: 'luma', account: 'Luma', requestedBy: 'campaign', projectId: project.id, opportunityId: opportunity.id, cost: { amount: 1200, currency: 'USD' } });
  database().prepare(`INSERT INTO executions(id, workspace_id, approval_id, kind, provider, status, simulated, external_id, started_at, finished_at) VALUES('ex1', ?, ?, 'publish_event', 'luma', 'succeeded', 0, 'evt-1', ?, ?)`).run(workspaceId, publish.id, now.toISOString(), now.toISOString());

  const lumaCalls: string[] = [];
  const lumaFetch = (async (url: URL | RequestInfo, init?: RequestInit) => {
    lumaCalls.push(String(url));
    assert.equal((init?.headers as Record<string, string>)['x-luma-api-key'], 'luma-key');
    return Response.json(String(url).includes('pagination_cursor=cur-2') ? LUMA_PAGE_2 : LUMA_PAGE_1);
  }) as typeof fetch;
  const hubspotFetch = (async (url: URL | RequestInfo, init?: RequestInit) => {
    assert.equal(String(url), HUBSPOT_MEETINGS_SEARCH_URL);
    assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer hs-token');
    return Response.json(HUBSPOT_PAGE);
  }) as typeof fetch;
  const connectors = { lumaGuests: lumaGuestsConnector('luma-key', lumaFetch), hubspotMeetings: hubspotMeetingsConnector('hs-token', hubspotFetch) };

  const first = await ingestWorkspaceMetrics(workspaceId, connectors, now);
  assert.deepEqual(first.errors, []);
  assert.equal(lumaCalls.length, 2, 'both guest pages are read');
  assert.ok(lumaCalls[0].startsWith(`${LUMA_GUESTS_URL}?event_id=evt-1`));
  const totals = metricTotals(workspaceId, { projectId: project.id });
  assert.deepEqual(totals.counts, { registration: 2, attendance: 1, open: 0, click: 0, reply: 1, meeting: 0 });
  assert.deepEqual(totals.costs, { USD: 1200 });
  assert.equal(listMetrics(workspaceId, { metric: 'meeting' }).length, 2, 'meetings are workspace-wide');
  assert.ok(listMetrics(workspaceId).every(item => item.source && item.sourceRef), 'every row names its source');

  const second = await ingestWorkspaceMetrics(workspaceId, connectors, now);
  assert.equal(second.added, 0, 're-ingesting is a no-op');
  const failing = await ingestWorkspaceMetrics(workspaceId, { lumaGuests: async () => { throw new Error('Luma refused the guest list (HTTP 401).'); } }, now);
  assert.deepEqual(failing.errors, ['Luma refused the guest list (HTTP 401).']);
});

test('opens from the email webhook attach to the sent message’s project, once per delivery', async (t) => {
  const { workspaceId, project } = setup(t);
  const contact = saveContact(workspaceId, { organization: 'Pier 27', kind: 'role_inbox', sourceUrl: 'https://pier27.example.org/events', consentBasis: 'published_for_contact', channels: [{ channel: 'email', address: 'events@pier27.example.org' }] });
  const thread = openThread(workspaceId, { contactId: contact.id, channelId: contact.channels[0].id, subject: 'Venue', projectId: project.id });
  const message = addOutboundDraft(workspaceId, { threadId: thread.id, body: 'Do you have room for 40?' });
  const approval = requestApproval(workspaceId, { kind: 'send_email', payload: { messageId: message.id, to: message.toAddress, subject: message.subject, body: message.body }, summary: 'Email', recipient: message.toAddress, channel: 'email', account: 'a', requestedBy: 'partnerships', expiresAt: '2099-01-01T00:00:00Z' });
  decideApproval(workspaceId, approval.id, { decision: 'approved', decidedBy: 'user' });
  const email = new FakeEmailProvider();
  await executeApproval(workspaceId, approval.id, { providers: { email } });
  const providerId = email.sent[0].providerMessageId;
  const event = { type: 'email.opened', data: { email_id: providerId, created_at: '2026-10-02T17:00:00Z' } };
  assert.deepEqual(handleInboundEmail(event, { webhookId: 'msg_open_1' }), { outcome: 'metric', recorded: true });
  assert.deepEqual(handleInboundEmail(event, { webhookId: 'msg_open_1' }), { outcome: 'metric', recorded: false }, 'a redelivered event is recorded once');
  assert.deepEqual(handleInboundEmail({ type: 'email.opened', data: { email_id: 'unknown' } }, { webhookId: 'msg_open_2' }), { outcome: 'metric', recorded: false });
  assert.deepEqual(metricTotals(workspaceId, { projectId: project.id }).counts.open, 1);
});
