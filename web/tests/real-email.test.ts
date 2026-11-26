import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { POST as inboundRoute } from '../app/api/inbound/email/route';
import { GET as unsubscribeGet, POST as unsubscribePost } from '../app/api/unsubscribe/route';
import { decideApproval, requestApproval } from '../lib/server/approvals/store';
import type { ComplianceConfig } from '../lib/server/executor/compliance';
import { executeApproval } from '../lib/server/executor/executor';
import { emailProviderForWorkspace } from '../lib/server/executor/providers/email';
import { FakeEmailProvider } from '../lib/server/executor/providers/fake';
import { buildMime, connectGmail, GMAIL_SEND_URL, GOOGLE_TOKEN_URL, type GoogleOAuthConfig } from '../lib/server/executor/providers/gmail';
import { RESEND_SEND_URL, ResendEmailProvider } from '../lib/server/executor/providers/resend';
import { handleInboundEmail, signWebhook, verifyWebhookSignature } from '../lib/server/outreach/inbound-webhook';
import { addOutboundDraft, isSuppressed, openThread, readThread, saveContact } from '../lib/server/outreach/store';
import { readUnsubscribeToken, replyAddress, threadFromReplyAddress, tokenSecret, unsubscribeToken } from '../lib/server/outreach/tokens';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { createGuestSession, createProject, listTriggers, saveBrief } from '../lib/server/workspace/repository';

const WEBHOOK_SECRET = `whsec_${Buffer.from('a-test-webhook-signing-secret').toString('base64')}`;
const SECRET = tokenSecret({ NODE_ENV: 'test' })!;
const INBOX = 'sponsors@aiinfra.example.org';
const compliance = (overrides: Partial<ComplianceConfig> = {}): ComplianceConfig => ({
  secret: SECRET, baseUrl: 'https://app.growthx.example', postalAddress: 'Acme Inc., 1 Market St, San Francisco, CA 94105', replyBase: 'replies@in.growthx.example', dailyCap: 50, ...overrides,
});

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'real-email-'));
  const previous = { path: process.env.EVENT_GTM_WORKSPACE_PATH, webhook: process.env.INBOUND_WEBHOOK_SECRET };
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  process.env.INBOUND_WEBHOOK_SECRET = WEBHOOK_SECRET;
  t.after(() => {
    closeDatabase();
    for (const [key, value] of [['EVENT_GTM_WORKSPACE_PATH', previous.path], ['INBOUND_WEBHOOK_SECRET', previous.webhook]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const workspaceId = createGuestSession().workspaceId;
  saveBrief(workspaceId, { company: 'Acme', website: 'https://acme.example', objective: 'partnerships', audience: 'Platform leads', topics: 'AI', geography: 'SF', from: '', to: '', budget: '', currency: 'USD', constraints: '' } as ResearchBrief, 0);
  const project = createProject(workspaceId, { playbookId: 'sponsor-v4', goal: 'Sponsor AI infra events', budget: { amount: 15000, currency: 'USD' } });
  database().prepare(`UPDATE projects SET stage = 'engage' WHERE id = ?`).run(project.id);
  const contact = saveContact(workspaceId, { organization: 'AI Infra Summit', kind: 'role_inbox', sourceUrl: 'https://aiinfra.example.org/sponsor', consentBasis: 'published_for_contact', channels: [{ channel: 'email', address: INBOX }] });
  const thread = openThread(workspaceId, { contactId: contact.id, channelId: contact.channels[0].id, subject: 'Sponsoring AI Infra Summit 2027', projectId: project.id });
  return { workspaceId, project, thread };
}

function approved(workspaceId: string, projectId: string, threadId: string, body = 'Could you share the 2027 sponsorship prospectus?') {
  const message = addOutboundDraft(workspaceId, { threadId, body });
  const approval = requestApproval(workspaceId, { kind: 'send_email', payload: { messageId: message.id, to: message.toAddress, subject: message.subject, body: message.body }, summary: 'Email', recipient: message.toAddress, channel: 'email', account: 'outreach@acme.example', requestedBy: 'partnerships', projectId, expiresAt: '2099-01-01T00:00:00.000Z' });
  decideApproval(workspaceId, approval.id, { decision: 'approved', decidedBy: 'user' });
  return { message, approval };
}

function signedRequest(payload: unknown, id = 'msg_1', timestamp = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET, body = JSON.stringify(payload)) {
  return new Request('https://app.growthx.example/api/inbound/email', { method: 'POST', body, headers: { 'content-type': 'application/json', 'svix-id': id, 'svix-timestamp': String(timestamp), 'svix-signature': signWebhook(JSON.stringify(payload), id, timestamp, secret) } });
}

// --- Signatures and tokens --------------------------------------------------------

test('webhook signatures verify only the exact body, recently, with the right secret', () => {
  const body = '{"type":"email.received"}';
  const now = new Date('2026-10-01T12:00:00Z');
  const ts = Math.floor(now.getTime() / 1000);
  const signature = signWebhook(body, 'evt_1', ts, WEBHOOK_SECRET);
  assert.equal(verifyWebhookSignature(body, { id: 'evt_1', timestamp: String(ts), signature }, WEBHOOK_SECRET, now), true);
  assert.equal(verifyWebhookSignature(`${body} `, { id: 'evt_1', timestamp: String(ts), signature }, WEBHOOK_SECRET, now), false, 'a changed body fails');
  assert.equal(verifyWebhookSignature(body, { id: 'evt_2', timestamp: String(ts), signature }, WEBHOOK_SECRET, now), false, 'the ID is signed');
  assert.equal(verifyWebhookSignature(body, { id: 'evt_1', timestamp: String(ts), signature }, `whsec_${Buffer.from('another').toString('base64')}`, now), false);
  assert.equal(verifyWebhookSignature(body, { id: 'evt_1', timestamp: String(ts - 600), signature: signWebhook(body, 'evt_1', ts - 600, WEBHOOK_SECRET) }, WEBHOOK_SECRET, now), false, 'replays older than five minutes fail');
  assert.equal(verifyWebhookSignature(body, { id: 'evt_1', timestamp: String(ts), signature: `v1,bogus ${signature}` }, WEBHOOK_SECRET, now), true, 'any listed signature may match (secret rotation)');
  assert.equal(verifyWebhookSignature(body, { id: 'evt_1', timestamp: String(ts), signature: null }, WEBHOOK_SECRET, now), false);
});

test('reply addresses and unsubscribe links are signed and survive lower-casing', () => {
  const threadId = 'thread_1b4e28ba-2fa1-11d2-883f-0016d3cca427';
  const address = replyAddress(threadId, 'replies@in.growthx.example', SECRET)!;
  assert.ok(address.split('@')[0].length <= 64);
  assert.equal(threadFromReplyAddress(address, SECRET), threadId);
  assert.equal(threadFromReplyAddress(address.toUpperCase(), SECRET), threadId);
  assert.equal(threadFromReplyAddress(address.replace(/\.[0-9a-f]{12}@/, '.000000000000@'), SECRET), null, 'a forged token is rejected');
  assert.equal(threadFromReplyAddress(address, 'another-secret-that-is-long-enough'), null);
  const token = unsubscribeToken('ws_1', 'Jane@Example.org', SECRET);
  assert.deepEqual(readUnsubscribeToken(token, SECRET), { workspaceId: 'ws_1', address: 'jane@example.org' });
  assert.equal(readUnsubscribeToken(`${token}x`, SECRET), null);
  assert.equal(tokenSecret({ NODE_ENV: 'production' }), null, 'production needs OUTREACH_TOKEN_SECRET');
});

// --- Out and back in, with the fake provider ---------------------------------------

test('an approved email goes out with footer, unsubscribe headers and a reply address; the signed reply comes back once', async (t) => {
  const { workspaceId, project, thread } = setup(t);
  const email = new FakeEmailProvider('outreach@acme.example');
  const { message, approval } = approved(workspaceId, project.id, thread.id);
  const outcome = await executeApproval(workspaceId, approval.id, { providers: { email }, compliance: compliance() });
  assert.equal(outcome.outcome, 'executed');
  const sent = email.sent[0];
  assert.ok(sent.body.startsWith(`${message.body}\n\n-- \nAcme Inc., 1 Market St`));
  assert.match(sent.body, /Reply "unsubscribe" or use this link .*https:\/\/app\.growthx\.example\/api\/unsubscribe\?t=/);
  assert.match(sent.headers!['List-Unsubscribe'], /^<https:\/\/app\.growthx\.example\/api\/unsubscribe\?t=.+>$/);
  assert.equal(sent.headers!['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  assert.equal(threadFromReplyAddress(sent.replyTo!, SECRET), thread.id);

  const reply = { type: 'email.received', data: { from: 'Dana <dana@aiinfra.example.org>', to: [sent.replyTo], subject: 'Re: Sponsoring AI Infra Summit 2027', text: 'Happy to chat — Gold is $25,000.\n\nOn Oct 1 Acme wrote:\n> Could you share...', message_id: '<CAF123@mail.aiinfra.example.org>' } };
  const response = await inboundRoute(signedRequest(reply, 'evt_reply'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { outcome: 'recorded', duplicate: false });
  const inbound = readThread(workspaceId, thread.id).messages.filter(item => item.direction === 'inbound');
  assert.equal(inbound.length, 1);
  assert.equal(inbound[0].simulated, false);
  assert.equal(inbound[0].fromAddress, 'dana@aiinfra.example.org', 'a colleague at the same organization may reply');
  assert.ok(listTriggers(workspaceId, project.id).some(item => item.kind === 'inbound_email' && item.outcome === 'task_created'), 'the project wakes');

  const redelivered = await inboundRoute(signedRequest(reply, 'evt_reply_retry'));
  assert.deepEqual(await redelivered.json(), { outcome: 'recorded', duplicate: true }, 'the same Message-ID is recorded once');
  assert.equal(readThread(workspaceId, thread.id).messages.filter(item => item.direction === 'inbound').length, 1);

  const spoof = handleInboundEmail({ type: 'email.received', data: { ...reply.data, from: 'attacker@evil.example.com', message_id: '<spoof@evil>' } }, { webhookId: 'evt_spoof' });
  assert.deepEqual(spoof, { outcome: 'ignored', reason: 'The sender is not at the contact’s domain.' });
  const unknown = handleInboundEmail({ type: 'email.received', data: { ...reply.data, to: ['replies@in.growthx.example'], message_id: '<other@x>' } }, { webhookId: 'evt_unknown' });
  assert.equal(unknown.outcome, 'ignored');

  assert.equal((await inboundRoute(new Request('https://x/api/inbound/email', { method: 'POST', body: JSON.stringify(reply), headers: { 'svix-id': 'a', 'svix-timestamp': String(Math.floor(Date.now() / 1000)), 'svix-signature': 'v1,AAAA' } }))).status, 401);
  delete process.env.INBOUND_WEBHOOK_SECRET;
  assert.equal((await inboundRoute(signedRequest(reply))).status, 503, 'no secret, no inbound');
});

test('the unsubscribe link asks first, then suppresses on POST; a bounce suppresses too', async (t) => {
  const { workspaceId, project, thread } = setup(t);
  const token = unsubscribeToken(workspaceId, INBOX, SECRET);
  const url = `https://app.growthx.example/api/unsubscribe?t=${encodeURIComponent(token)}`;
  const confirm = await unsubscribeGet(new Request(url));
  assert.equal(confirm.status, 200);
  assert.match(await confirm.text(), /Stop these emails\?.*sponsors@aiinfra\.example\.org.*<form method="post"/s);
  assert.equal(isSuppressed(workspaceId, 'email', INBOX), false, 'opening the link changes nothing');
  const pending = approved(workspaceId, project.id, thread.id, 'Still queued.');
  const done = await unsubscribePost(new Request(url, { method: 'POST', body: 'List-Unsubscribe=One-Click', headers: { 'content-type': 'application/x-www-form-urlencoded' } }));
  assert.match(await done.text(), /You are unsubscribed/);
  assert.equal(isSuppressed(workspaceId, 'email', INBOX), true);
  assert.equal((await executeApproval(workspaceId, pending.approval.id, { providers: { email: new FakeEmailProvider() }, compliance: compliance() })).outcome, 'refused');
  assert.equal((await unsubscribeGet(new Request('https://app.growthx.example/api/unsubscribe?t=forged.token'))).status, 400);

  const other = setup(t);
  const email = new FakeEmailProvider();
  const sent = approved(other.workspaceId, other.project.id, other.thread.id);
  await executeApproval(other.workspaceId, sent.approval.id, { providers: { email }, compliance: compliance() });
  const providerId = email.sent[0].providerMessageId;
  const bounce = handleInboundEmail({ type: 'email.bounced', data: { email_id: providerId, to: [INBOX] } }, { webhookId: 'evt_bounce' });
  assert.deepEqual(bounce, { outcome: 'suppressed', workspaceId: other.workspaceId, addresses: [INBOX] });
  assert.equal(readThread(other.workspaceId, other.thread.id).messages.find(item => item.id === sent.message.id)?.status, 'bounced');
  assert.equal(isSuppressed(other.workspaceId, 'email', INBOX), true);
});

test('a workspace’s daily send cap holds sends until there is room', async (t) => {
  const { workspaceId, project, thread } = setup(t);
  const email = new FakeEmailProvider();
  const capped = compliance({ dailyCap: 2 });
  const results = [];
  for (const body of ['First note.', 'Second note.', 'Third note.']) results.push(await executeApproval(workspaceId, approved(workspaceId, project.id, thread.id, body).approval.id, { providers: { email }, compliance: capped }));
  assert.deepEqual(results.map(item => item.outcome === 'refused' ? item.reason : item.outcome), ['executed', 'executed', 'cap_reached']);
  assert.equal(email.sent.length, 2);
});

// --- Real providers (with recorded HTTP) ------------------------------------------

test('real delivery is refused without an unsubscribe link and postal address, and Resend gets the exact request', async (t) => {
  const { workspaceId, project, thread } = setup(t);
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = (async (url: URL | RequestInfo, init?: RequestInit) => { calls.push({ url: String(url), init: init! }); return Response.json({ id: 're_123' }); }) as typeof fetch;
  const resend = new ResendEmailProvider('outreach@acme.example', 're_test_key', fetcher);
  const first = approved(workspaceId, project.id, thread.id);
  const refused = await executeApproval(workspaceId, first.approval.id, { providers: { email: resend }, compliance: compliance({ postalAddress: null }) });
  assert.deepEqual(refused.outcome === 'refused' && refused.reason, 'not_configured');
  assert.equal(calls.length, 0);
  const noLink = await executeApproval(workspaceId, first.approval.id, { providers: { email: resend }, compliance: compliance({ baseUrl: null }) });
  assert.deepEqual(noLink.outcome === 'refused' && noLink.reason, 'not_configured');

  const sent = await executeApproval(workspaceId, first.approval.id, { providers: { email: resend }, compliance: compliance() });
  assert.equal(sent.outcome, 'executed');
  assert.equal(calls[0].url, RESEND_SEND_URL);
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, 'Bearer re_test_key');
  const body = JSON.parse(String(calls[0].init.body));
  assert.deepEqual(Object.keys(body).sort(), ['from', 'headers', 'reply_to', 'subject', 'text', 'to']);
  assert.deepEqual(body.to, [INBOX]);
  assert.ok(body.headers['List-Unsubscribe']);
  const message = readThread(workspaceId, thread.id).messages.find(item => item.id === first.message.id)!;
  assert.deepEqual([message.status, message.simulated, message.providerMessageId], ['sent', false, 'resend:re_123']);
  assert.throws(() => emailProviderForWorkspace(workspaceId, { NODE_ENV: 'production', EMAIL_PROVIDER: 'resend' }), /needs RESEND_API_KEY and EMAIL_FROM/);
  assert.equal(emailProviderForWorkspace(workspaceId, { NODE_ENV: 'production', EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 'k', EMAIL_FROM: 'outreach@acme.example' })?.name, 'resend');
  assert.equal(emailProviderForWorkspace(workspaceId, { NODE_ENV: 'production' }), null, 'production sends nothing unless configured');
});

test('Gmail sends as the client with sealed tokens and header-safe MIME', async (t) => {
  const { workspaceId, project, thread } = setup(t);
  const mime = buildMime({ messageId: 'm', to: INBOX, subject: 'Hello\r\nBcc: everyone@example.com', body: 'Line one\nLine two', from: 'me@acme.example', headers: { 'X-Ok': 'yes\r\nInjected: 1' } });
  const headerBlock = mime.split('\r\n\r\n')[0];
  assert.ok(!/^Bcc:/m.test(headerBlock) && !/^Injected:/m.test(headerBlock), 'line breaks cannot add headers');

  const config: GoogleOAuthConfig = { clientId: 'client', clientSecret: 'shh', redirectUri: 'https://app.growthx.example/api/mailbox/google/callback' };
  const idToken = `x.${Buffer.from(JSON.stringify({ email: 'Founder@Acme.example', email_verified: true })).toString('base64url')}.y`;
  const calls: Array<{ url: string; body: string; auth?: string }> = [];
  const fetcher = (async (url: URL | RequestInfo, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? ''), auth: (init?.headers as Record<string, string> | undefined)?.authorization });
    if (String(url) === GOOGLE_TOKEN_URL) return Response.json(String(init?.body).includes('grant_type=authorization_code')
      ? { access_token: 'ya29.first', expires_in: 1, refresh_token: '1//refresh-secret', id_token: idToken, scope: 'https://www.googleapis.com/auth/gmail.send openid email' }
      : { access_token: 'ya29.refreshed', expires_in: 3600 });
    return Response.json({ id: '18c0ffee', threadId: 't1' });
  }) as typeof fetch;
  const connected = await connectGmail(workspaceId, { code: 'auth-code', config, secret: SECRET, connectedBy: 'user', fetcher });
  assert.deepEqual(connected, { email: 'founder@acme.example' });
  const stored = database().prepare('SELECT * FROM mailbox_connections WHERE workspace_id = ?').get(workspaceId) as Record<string, string>;
  assert.ok(!JSON.stringify(stored).includes('refresh-secret') && !JSON.stringify(stored).includes('ya29'), 'tokens are sealed at rest');

  const provider = emailProviderForWorkspace(workspaceId, { NODE_ENV: 'test', GOOGLE_OAUTH_CLIENT_ID: 'client', GOOGLE_OAUTH_CLIENT_SECRET: 'shh', APP_BASE_URL: 'https://app.growthx.example' }, fetcher)!;
  assert.equal(provider.name, 'gmail');
  assert.equal(provider.account, 'founder@acme.example', 'mail is sent from the client’s own mailbox');
  const { approval } = approved(workspaceId, project.id, thread.id);
  const sent = await executeApproval(workspaceId, approval.id, { providers: { email: provider }, compliance: compliance() });
  assert.equal(sent.outcome, 'executed');
  const send = calls.find(call => call.url === GMAIL_SEND_URL)!;
  assert.equal(send.auth, 'Bearer ya29.refreshed', 'an expired access token is refreshed first');
  const raw = Buffer.from(JSON.parse(send.body).raw, 'base64url').toString('utf8');
  assert.match(raw, /^From: founder@acme\.example\r\nTo: sponsors@aiinfra\.example\.org\r\n/);
  assert.match(raw, /\r\nReply-To: replies\+[0-9a-f-]{36}\.[0-9a-f]{12}@in\.growthx\.example\r\n/);
  assert.match(raw, /\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n/);
  assert.equal(readThread(workspaceId, thread.id).messages.find(item => item.direction === 'outbound')?.providerMessageId, 'gmail:18c0ffee');
});
