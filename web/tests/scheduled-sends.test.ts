import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database, transaction } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { decideApproval, insertApprovalRequest, readApproval, readExecution } from '../lib/server/approvals/store';
import { buildCalendar } from '../lib/server/campaigns/facts';
import { attachApproval, listCampaigns, upsertAsset, upsertCampaign } from '../lib/server/campaigns/store';
import { runDueSchedules } from '../lib/server/discovery/scheduler';
import type { ExecutorProviders } from '../lib/server/executor/executor';
import { FakeEmailProvider } from '../lib/server/executor/providers/fake';
import { CopyReadySocialProvider, socialProviderFromEnv } from '../lib/server/executor/providers/social';
import { receiveReply } from '../lib/server/outreach/inbox';
import { addOutboundDraft, openThread, readThread, saveContact } from '../lib/server/outreach/store';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { createGuestSession, createOpportunity, createProject, createRun, readWorkspaceSnapshot, saveBrief } from '../lib/server/workspace/repository';

const T0 = new Date('2026-10-01T12:00:00.000Z');
const at = (iso: string) => () => new Date(iso);

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'scheduled-sends-'));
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
  // Projects with no Web Scout stage get no discovery sweeps, so ticks here only run approvals.
  database().prepare(`UPDATE projects SET stage = 'promote' WHERE id = ?`).run(project.id);
  const opportunity = createOpportunity(workspaceId, { title: 'Builders Dinner', action: 'host', state: 'planned', rationale: 'Owned event.', evidenceIds: ['brief:1'] });
  const { tasks } = createRun(workspaceId, { idempotencyKey: 'campaign', initialRole: 'campaign', objective: 'Plan the Builders Dinner campaign.', projectId: project.id });
  database().prepare(`UPDATE tasks SET status = 'succeeded' WHERE workspace_id = ?`).run(workspaceId);
  return { workspaceId, project, opportunity, taskId: tasks[0].id };
}

/** Two campaign assets, each with a pending approval, as Campaign Launcher leaves them. */
function campaignAssets(workspaceId: string, projectId: string, opportunityId: string, taskId: string) {
  const { slots } = buildCalendar('2026-11-20', ['linkedin'], T0);
  return transaction(() => {
    const { campaign } = upsertCampaign(workspaceId, { projectId, opportunityId, name: 'Launch', eventDate: '2026-11-20', eventLocation: 'Pier 27', draftVersion: 2, channels: ['linkedin'], calendar: slots, createdBy: 'campaign' });
    return slots.slice(0, 2).map(slot => {
      const content = { title: `${slot.label}: Builders Dinner`, subject: null, body: `Builders Dinner on Nov 20 at Pier 27 (${slot.purpose}).`, cta: 'Request an invite' };
      const asset = upsertAsset(workspaceId, campaign.id, { slot, content, creativeUrl: null, scheduledFor: slot.scheduledFor });
      const approval = insertApprovalRequest(workspaceId, {
        kind: 'post_social', payload: { campaignAssetId: asset.id, campaignId: campaign.id, channel: slot.channel, purpose: slot.purpose, ...content, creativeUrl: null, scheduledFor: slot.scheduledFor, eventDate: '2026-11-20' },
        summary: slot.label, recipient: null, channel: slot.channel, account: 'Your linkedin account · copy-ready, you post it', requestedBy: 'campaign', projectId, opportunityId, taskId,
        scheduledFor: slot.scheduledFor, expiresAt: new Date(Date.parse(slot.scheduledFor) + 86_400_000).toISOString(),
      }, T0);
      attachApproval(workspaceId, asset.id, approval.id);
      return { asset, approval, slot };
    });
  });
}

const providers = (email = new FakeEmailProvider()): ExecutorProviders => ({ email, social: new CopyReadySocialProvider(), luma: null });

test('a due approved asset runs once as copy-ready with a reminder; an unapproved one never runs', async (t) => {
  const { workspaceId, project, opportunity, taskId } = setup(t);
  const [announce, reminder] = campaignAssets(workspaceId, project.id, opportunity.id, taskId);
  assert.equal(announce.slot.scheduledFor, '2026-10-23T16:00:00.000Z');
  decideApproval(workspaceId, announce.approval.id, { decision: 'approved', decidedBy: 'user' }, T0);
  assert.equal(listCampaigns(workspaceId)[0].assets.find(item => item.id === announce.asset.id)?.status, 'approved');

  const tick = (iso: string) => runDueSchedules(workspaceId, { now: at(iso), providers: providers() });
  const early = await tick('2026-10-23T15:59:00Z');
  assert.equal(early.executions.length, 0, 'not before its time');
  assert.equal(early.nextDueAt, '2026-10-23T16:00:00.000Z', 'the scheduler wakes for it');

  const due = await tick('2026-10-23T16:01:00Z');
  assert.deepEqual(due.executions.map(item => [item.approvalId, item.result.outcome]), [[announce.approval.id, 'executed']]);
  const execution = readExecution(workspaceId, announce.approval.id)!;
  assert.deepEqual([execution.provider, execution.result?.mode, execution.result?.posted], ['copy-ready', 'copy_ready', false]);
  assert.equal(readApproval(workspaceId, announce.approval.id).status, 'executed');
  assert.equal(listCampaigns(workspaceId)[0].assets.find(item => item.id === announce.asset.id)?.status, 'done');
  const reminderEvent = readWorkspaceSnapshot(workspaceId).events.find(item => item.kind === 'campaign.asset_ready');
  assert.match(reminderEvent!.message, /It is time to post .* the app did not post it/);

  assert.equal((await tick('2026-10-23T17:00:00Z')).executions.length, 0, 'it runs once');
  assert.equal(database().prepare('SELECT COUNT(*) AS n FROM executions WHERE approval_id = ?').get(announce.approval.id)!.n, 1);

  // The reminder slot was never approved: at and after its time nothing runs, and it expires.
  assert.equal((await tick('2026-11-06T16:30:00Z')).executions.length, 0);
  await tick('2026-11-08T00:00:00Z');
  assert.equal(readApproval(workspaceId, reminder.approval.id).status, 'expired');
  assert.equal(readExecution(workspaceId, reminder.approval.id), null);
});

test('a rejected asset is dropped, and turning on API posting without an adapter stops the run', async (t) => {
  const { workspaceId, project, opportunity, taskId } = setup(t);
  const [announce, reminder] = campaignAssets(workspaceId, project.id, opportunity.id, taskId);
  decideApproval(workspaceId, reminder.approval.id, { decision: 'rejected', decidedBy: 'user' }, T0);
  assert.equal(listCampaigns(workspaceId)[0].assets.find(item => item.id === reminder.asset.id)?.status, 'cancelled');
  decideApproval(workspaceId, announce.approval.id, { decision: 'approved', decidedBy: 'user' }, T0);
  assert.equal(socialProviderFromEnv({ SOCIAL_API_POSTING: 'true' }), null);
  const flagged = await runDueSchedules(workspaceId, { now: at('2026-10-23T16:01:00Z'), providers: { email: null, social: null } });
  assert.deepEqual(flagged.executions.map(item => item.result.outcome === 'refused' && item.result.reason), ['no_provider']);
  assert.equal(readExecution(workspaceId, announce.approval.id), null, 'nothing pretends to post');
});

test('a scheduled email sends when due, and a follow-up is withdrawn once the contact replies', async (t) => {
  const { workspaceId, project, taskId } = setup(t);
  const contact = saveContact(workspaceId, { organization: 'Pier 27', kind: 'role_inbox', sourceUrl: 'https://pier27.example.org/events', consentBasis: 'published_for_contact', projectId: project.id, channels: [{ channel: 'email', address: 'events@pier27.example.org' }] });
  const thread = openThread(workspaceId, { contactId: contact.id, channelId: contact.channels[0].id, subject: 'Venue for 40 on Nov 20', projectId: project.id });
  const request = (body: string, scheduledFor: string) => {
    const message = addOutboundDraft(workspaceId, { threadId: thread.id, body, scheduledFor });
    const approval = insertApprovalRequest(workspaceId, { kind: 'send_email', payload: { messageId: message.id, to: message.toAddress, subject: message.subject, body: message.body }, summary: body.slice(0, 40), recipient: message.toAddress, channel: 'email', account: 'outreach@acme.example', requestedBy: 'partnerships', projectId: project.id, taskId, scheduledFor, expiresAt: '2026-12-31T00:00:00.000Z' }, T0);
    decideApproval(workspaceId, approval.id, { decision: 'approved', decidedBy: 'user' }, T0);
    return { message, approval };
  };
  const first = request('Do you have room for 40 on Nov 20?', '2026-10-02T16:00:00.000Z');
  const followUp = request('Following up on the venue question below.', '2026-10-06T16:00:00.000Z');
  const email = new FakeEmailProvider();

  assert.equal((await runDueSchedules(workspaceId, { now: at('2026-10-02T12:00:00Z'), providers: providers(email) })).executions.length, 0);
  const sent = await runDueSchedules(workspaceId, { now: at('2026-10-02T16:05:00Z'), providers: providers(email) });
  assert.deepEqual(sent.executions.map(item => item.result.outcome), ['executed']);
  assert.equal(email.sent.length, 1);

  receiveReply(workspaceId, { fromAddress: 'events@pier27.example.org', subject: 'Re: Venue', body: 'Yes, we can host 40. Pricing to follow.', provider: 'fake', providerMessageId: '<reply@pier27>', simulated: true, receivedAt: '2026-10-03T09:00:00Z' });
  const later = await runDueSchedules(workspaceId, { now: at('2026-10-06T16:05:00Z'), providers: providers(email) });
  assert.deepEqual(later.executions.map(item => item.result.outcome === 'refused' && item.result.reason), ['replied']);
  assert.equal(email.sent.length, 1, 'the follow-up was not sent');
  assert.equal(readApproval(workspaceId, followUp.approval.id).status, 'rejected');
  assert.equal(readThread(workspaceId, thread.id).messages.find(item => item.id === followUp.message.id)?.status, 'cancelled');
  assert.equal(readApproval(workspaceId, first.approval.id).status, 'executed');
  assert.equal((await runDueSchedules(workspaceId, { now: at('2026-10-07T16:05:00Z'), providers: providers(email) })).executions.length, 0, 'nothing is retried');
});
