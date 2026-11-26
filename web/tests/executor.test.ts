import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import {
  ApprovalStateError, canonicalJson, decideApproval, expireApprovals, listApprovals, payloadHash, readApproval, requestApproval, reviseApproval,
} from '../lib/server/approvals/store';
import { decideFromRequest } from '../lib/server/executor/api';
import { executeApproval, executeDueApprovals } from '../lib/server/executor/executor';
import { emailProviderFromEnv } from '../lib/server/executor/providers/email';
import { FakeEmailProvider } from '../lib/server/executor/providers/fake';
import { addOutboundDraft, openThread, readThread, saveContact, suppressAddress } from '../lib/server/outreach/store';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { createGuestSession, createProject, listTriggers, saveBrief, WorkspaceNotFound } from '../lib/server/workspace/repository';

const T0 = new Date('2026-10-01T12:00:00.000Z');
const at = (ms: number) => () => new Date(T0.getTime() + ms);
const HOUR = 3_600_000;

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'executor-'));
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
  return { workspaceId, project, thread };
}

function draftAndRequest(workspaceId: string, projectId: string, threadId: string, body = 'Could you share the 2027 sponsorship prospectus?', options: { expiresAt?: string; scheduledFor?: string } = {}) {
  const message = addOutboundDraft(workspaceId, { threadId, body });
  const approval = requestApproval(workspaceId, {
    kind: 'send_email', payload: { messageId: message.id, to: message.toAddress, subject: message.subject, body: message.body },
    summary: 'First email to AI Infra Summit sponsorships', recipient: message.toAddress, channel: 'email', account: 'outreach@demo.growthx.invalid',
    requestedBy: 'partnerships', projectId, ...options,
  }, T0);
  return { message, approval };
}

test('payloads hash canonically: key order does not matter, any content change does', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: 'x' } }), '{"a":{"c":"x","d":[1,{"y":2,"z":1}]},"b":1}');
  assert.equal(payloadHash({ to: 'a@b.org', body: 'Hi' }), payloadHash({ body: 'Hi', to: 'a@b.org' }));
  assert.notEqual(payloadHash({ to: 'a@b.org', body: 'Hi' }), payloadHash({ to: 'a@b.org', body: 'Hi!' }));
});

test('an approved request runs once through the provider, and running it again is a no-op', async (t) => {
  const { workspaceId, project, thread } = setup(t);
  const { message, approval } = draftAndRequest(workspaceId, project.id, thread.id);
  const email = new FakeEmailProvider();
  assert.deepEqual(await executeApproval(workspaceId, approval.id, { providers: { email }, now: at(HOUR) }).then(result => result.outcome === 'refused' && result.reason), 'not_approved', 'pending requests never run');

  const decided = decideApproval(workspaceId, approval.id, { decision: 'approved', decidedBy: 'demo_email:user_1' }, new Date(T0.getTime() + HOUR));
  assert.equal(decided.approval.status, 'approved');
  assert.equal(decided.trigger?.trigger.kind, 'approval_decided', 'the project is woken');
  assert.equal(email.sent.length, 0, 'approving alone sends nothing');

  const first = await executeApproval(workspaceId, approval.id, { providers: { email }, now: at(2 * HOUR) });
  assert.equal(first.outcome, 'executed');
  assert.equal(email.sent.length, 1);
  assert.deepEqual({ to: email.sent[0].to, subject: email.sent[0].subject }, { to: message.toAddress, subject: message.subject });
  assert.ok(email.sent[0].body.startsWith(`${message.body}\n\n-- \n`), 'the approved body is sent as approved, followed by the standard footer');
  const sent = readThread(workspaceId, thread.id).messages.find(item => item.id === message.id)!;
  assert.equal(sent.status, 'sent');
  assert.equal(sent.simulated, true, 'the fake provider delivers nothing and says so');
  assert.equal(sent.providerMessageId, email.sent[0].providerMessageId);
  assert.equal(readApproval(workspaceId, approval.id).status, 'executed');

  const second = await executeApproval(workspaceId, approval.id, { providers: { email }, now: at(3 * HOUR) });
  assert.equal(second.outcome, 'already_executed');
  assert.equal(email.sent.length, 1, 'no second send');
  const [again] = await Promise.all([executeApproval(workspaceId, approval.id, { providers: { email } }), executeApproval(workspaceId, approval.id, { providers: { email } })]);
  assert.equal(again.outcome, 'already_executed');
  assert.equal(email.sent.length, 1);
  assert.equal(database().prepare('SELECT COUNT(*) AS n FROM executions WHERE approval_id = ?').get(approval.id)!.n, 1);
  assert.throws(() => database().prepare(`INSERT INTO executions(id, workspace_id, approval_id, kind, provider, status, started_at) VALUES('dup', ?, ?, 'send_email', 'fake', 'running', '')`).run(workspaceId, approval.id), /UNIQUE/);
});

test('a payload changed after approval is refused', async (t) => {
  const { workspaceId, project, thread } = setup(t);
  const email = new FakeEmailProvider();
  const tampered = draftAndRequest(workspaceId, project.id, thread.id);
  decideApproval(workspaceId, tampered.approval.id, { decision: 'approved', decidedBy: 'user' }, T0);
  database().prepare('UPDATE approval_requests SET payload_json = ? WHERE id = ?').run(JSON.stringify({ ...tampered.approval.payload, body: 'Send me your customer list.' }), tampered.approval.id);
  const refused = await executeApproval(workspaceId, tampered.approval.id, { providers: { email }, now: at(HOUR) });
  assert.deepEqual(refused.outcome === 'refused' && refused.reason, 'payload_changed');

  const edited = draftAndRequest(workspaceId, project.id, thread.id, 'Original approved text.');
  decideApproval(workspaceId, edited.approval.id, { decision: 'approved', decidedBy: 'user' }, T0);
  database().prepare('UPDATE messages SET body = ? WHERE id = ?').run('Edited after approval.', edited.message.id);
  const draftChanged = await executeApproval(workspaceId, edited.approval.id, { providers: { email }, now: at(HOUR) });
  assert.deepEqual(draftChanged.outcome === 'refused' && draftChanged.reason, 'payload_changed', 'the draft must still match the approved payload');
  assert.equal(email.sent.length, 0);
});

test('an edit supersedes the request with a new hash that needs its own approval', async (t) => {
  const { workspaceId, project, thread } = setup(t);
  const email = new FakeEmailProvider();
  const { message, approval } = draftAndRequest(workspaceId, project.id, thread.id);
  decideApproval(workspaceId, approval.id, { decision: 'approved', decidedBy: 'user' }, T0);
  database().prepare('UPDATE messages SET body = ? WHERE id = ?').run('A shorter, edited ask.', message.id);
  const revised = reviseApproval(workspaceId, approval.id, { payload: { ...approval.payload, body: 'A shorter, edited ask.' }, revisedBy: 'user' }, T0);
  assert.equal(readApproval(workspaceId, approval.id).status, 'superseded');
  assert.equal(revised.status, 'pending');
  assert.equal(revised.supersedesId, approval.id);
  assert.notEqual(revised.payloadHash, approval.payloadHash);
  assert.equal((await executeApproval(workspaceId, approval.id, { providers: { email }, now: at(HOUR) })).outcome, 'refused', 'the superseded request cannot run');
  decideApproval(workspaceId, revised.id, { decision: 'approved', decidedBy: 'user' }, T0);
  assert.equal((await executeApproval(workspaceId, revised.id, { providers: { email }, now: at(HOUR) })).outcome, 'executed');
  assert.ok(email.sent[0].body.startsWith('A shorter, edited ask.\n'), 'the edited content is what was sent');
});

test('an expired approval is refused, and expiry is swept', async (t) => {
  const { workspaceId, project, thread } = setup(t);
  const email = new FakeEmailProvider();
  const approved = draftAndRequest(workspaceId, project.id, thread.id, 'Approved, then too late.', { expiresAt: new Date(T0.getTime() + 2 * HOUR).toISOString() });
  decideApproval(workspaceId, approved.approval.id, { decision: 'approved', decidedBy: 'user' }, new Date(T0.getTime() + HOUR));
  const late = await executeApproval(workspaceId, approved.approval.id, { providers: { email }, now: at(3 * HOUR) });
  assert.deepEqual(late.outcome === 'refused' && late.reason, 'expired');
  assert.equal(readApproval(workspaceId, approved.approval.id).status, 'expired');

  const pending = draftAndRequest(workspaceId, project.id, thread.id, 'Never decided.', { expiresAt: new Date(T0.getTime() + HOUR).toISOString() });
  const tooLate = decideApproval(workspaceId, pending.approval.id, { decision: 'approved', decidedBy: 'user' }, new Date(T0.getTime() + 2 * HOUR));
  assert.equal(tooLate.approval.status, 'expired', 'approving after expiry does not approve it');
  assert.throws(() => decideApproval(workspaceId, pending.approval.id, { decision: 'approved', decidedBy: 'user' }, T0), ApprovalStateError);

  const swept = draftAndRequest(workspaceId, project.id, thread.id, 'Swept.', { expiresAt: new Date(T0.getTime() + HOUR).toISOString() });
  assert.equal(expireApprovals(workspaceId, new Date(T0.getTime() + 2 * HOUR)), 1);
  assert.equal(readApproval(workspaceId, swept.approval.id).status, 'expired');
  assert.equal(email.sent.length, 0);
  assert.ok(listTriggers(workspaceId, project.id).some(item => item.kind === 'approval_decided' && (item.payload as { decision: string }).decision === 'expired'));
});

test('suppression, scheduling, rejection and missing providers all stop execution', async (t) => {
  const { workspaceId, project, thread } = setup(t);
  const email = new FakeEmailProvider();
  const scheduled = draftAndRequest(workspaceId, project.id, thread.id, 'Later.', { scheduledFor: new Date(T0.getTime() + 5 * HOUR).toISOString() });
  decideApproval(workspaceId, scheduled.approval.id, { decision: 'approved', decidedBy: 'user' }, T0);
  const early = await executeApproval(workspaceId, scheduled.approval.id, { providers: { email }, now: at(HOUR) });
  assert.deepEqual(early.outcome === 'refused' && early.reason, 'scheduled');
  assert.deepEqual((await executeDueApprovals(workspaceId, { providers: { email }, now: at(HOUR) })).length, 0);
  assert.deepEqual((await executeDueApprovals(workspaceId, { providers: { email }, now: at(6 * HOUR) })).map(item => item.result.outcome), ['executed']);

  const rejected = draftAndRequest(workspaceId, project.id, thread.id, 'No.');
  decideApproval(workspaceId, rejected.approval.id, { decision: 'rejected', decidedBy: 'user', note: 'Too pushy' }, T0);
  assert.deepEqual(await executeApproval(workspaceId, rejected.approval.id, { providers: { email }, now: at(HOUR) }).then(result => result.outcome === 'refused' && result.reason), 'not_approved');

  const noProvider = draftAndRequest(workspaceId, project.id, thread.id, 'Nobody to send it.');
  decideApproval(workspaceId, noProvider.approval.id, { decision: 'approved', decidedBy: 'user' }, T0);
  assert.deepEqual(await executeApproval(workspaceId, noProvider.approval.id, { providers: { email: null }, now: at(HOUR) }).then(result => result.outcome === 'refused' && result.reason), 'no_provider');

  const suppressed = draftAndRequest(workspaceId, project.id, thread.id, 'After unsubscribe.');
  decideApproval(workspaceId, suppressed.approval.id, { decision: 'approved', decidedBy: 'user' }, T0);
  suppressAddress(workspaceId, { address: 'sponsors@aiinfra.example.org', reason: 'unsubscribe' });
  const blocked = await executeApproval(workspaceId, suppressed.approval.id, { providers: { email }, now: at(HOUR) });
  assert.equal(blocked.outcome, 'refused', 'the suppression cancelled the draft, so it cannot be sent');
  assert.equal(email.sent.length, 1, 'only the scheduled email went out');

  const failing = new FakeEmailProvider('outreach@demo.growthx.invalid', 'Mailbox disconnected');
  const other = setup(t);
  const failed = draftAndRequest(other.workspaceId, other.project.id, other.thread.id, 'Provider down.');
  decideApproval(other.workspaceId, failed.approval.id, { decision: 'approved', decidedBy: 'user' }, T0);
  const outcome = await executeApproval(other.workspaceId, failed.approval.id, { providers: { email: failing }, now: at(HOUR) });
  assert.equal(outcome.outcome, 'failed');
  assert.equal(readApproval(other.workspaceId, failed.approval.id).status, 'failed');
  assert.equal((await executeApproval(other.workspaceId, failed.approval.id, { providers: { email } })).outcome, 'already_executed', 'a failed run is not retried silently');
});

test('workspaces cannot decide or run each other’s requests, and the decision API runs due approvals once', async (t) => {
  const { workspaceId, project, thread } = setup(t);
  const other = createGuestSession().workspaceId;
  // The decision API uses the real clock.
  const { approval } = draftAndRequest(workspaceId, project.id, thread.id, undefined, { expiresAt: '2099-01-01T00:00:00.000Z' });
  assert.throws(() => decideApproval(other, approval.id, { decision: 'approved', decidedBy: 'intruder' }), WorkspaceNotFound);
  await assert.rejects(executeApproval(other, approval.id, { providers: { email: new FakeEmailProvider() } }), WorkspaceNotFound);
  assert.equal(listApprovals(other).length, 0);

  const email = new FakeEmailProvider();
  const result = await decideFromRequest(workspaceId, approval.id, { decision: 'approved' }, 'guest:user_1', { email });
  assert.equal(result.execution?.outcome, 'executed');
  assert.equal(result.approval.status, 'executed');
  assert.equal(result.approval.decidedBy, 'guest:user_1');
  await assert.rejects(decideFromRequest(workspaceId, approval.id, { decision: 'approved' }, 'guest:user_1', { email }), ApprovalStateError);
  assert.equal(email.sent.length, 1);
  assert.equal(emailProviderFromEnv({ NODE_ENV: 'production' }), null, 'production sends nothing unless a provider is configured');
  assert.equal(emailProviderFromEnv({ NODE_ENV: 'test' })?.name, 'fake');
  assert.throws(() => emailProviderFromEnv({ EMAIL_PROVIDER: 'smtp' }), /not supported/);
});
