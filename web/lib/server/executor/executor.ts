import { randomUUID } from 'node:crypto';
import { database as db, transaction as withTransaction } from '@growthx/storage';
import type { ApprovalRequest, ExecuteOutcome, SendEmailPayload } from '../../contracts/approval';
import { canonicalJson, mapApproval, mapExecution, payloadHash, readExecution } from '../approvals/store';
import { confirmedFacts } from '../campaigns/facts';
import { buildLumaPayload, type LumaEventPayload } from '../campaigns/luma-payload';
import { recordTaskEvent, WorkspaceNotFound } from '../workspace/repository';
import { complianceFromEnv, prepareEmail, sentInLastDay, type ComplianceConfig } from './compliance';
import { deliversRealEmail, type EmailProvider } from './providers/email';
import type { LumaProvider } from './providers/luma';
import type { SocialProvider } from './providers/social';

// The only code that acts on the outside world. It runs an approval request
// once, and only when: a person approved it, it has not expired, it is due,
// and the stored payload still hashes to what was approved. Each kind then
// re-checks its own source of truth (the email draft, the confirmed event
// facts) before acting. Agents cannot import this module
// (see tests/import-boundary.test.ts).

export interface ExecutorProviders {
  email?: EmailProvider | null;
  luma?: LumaProvider | null;
  social?: SocialProvider | null;
}

type Row = Record<string, unknown>;
type Refusal = Extract<ExecuteOutcome, { outcome: 'refused' }>;
interface ActionResult { externalId: string | null; externalUrl: string | null; simulated: boolean; result: Record<string, unknown> }

/** What a kind does once every check passed. claim() runs in the claiming transaction; finish() in the closing one. */
interface Action {
  provider: string;
  claim(now: string): void;
  perform(): Promise<ActionResult>;
  succeeded(result: ActionResult, finished: string): string | null;
  failed(finished: string): void;
}

function refuse(reason: Refusal['reason'], detail: string): Refusal {
  return { outcome: 'refused', reason, detail };
}

function emailAction(workspaceId: string, approval: ApprovalRequest, providers: ExecutorProviders, now: Date, compliance: ComplianceConfig): Refusal | Action {
  const payload = approval.payload as Partial<SendEmailPayload>;
  if (typeof payload.messageId !== 'string' || typeof payload.to !== 'string' || typeof payload.subject !== 'string' || typeof payload.body !== 'string') return refuse('payload_changed', 'The approved payload is not a complete email.');
  const email = payload as SendEmailPayload;
  const message = db().prepare(`SELECT * FROM messages WHERE id = ? AND workspace_id = ? AND direction = 'outbound'`).get(email.messageId, workspaceId) as Row | undefined;
  if (!message || String(message.to_address) !== email.to || String(message.subject) !== email.subject || String(message.body) !== email.body) {
    return refuse('payload_changed', 'The draft changed after it was approved; approve the new version instead.');
  }
  if (!['draft', 'queued'].includes(String(message.status))) return refuse('not_approved', `The draft is ${String(message.status)} and cannot be sent.`);
  // A scheduled follow-up stops once the contact has replied after it was requested.
  if (approval.scheduledFor && db().prepare(`SELECT 1 FROM messages WHERE workspace_id = ? AND thread_id = ? AND direction = 'inbound' AND created_at > ?`).get(workspaceId, String(message.thread_id), approval.createdAt)) {
    db().prepare(`UPDATE approval_requests SET status = 'rejected', decided_by = 'system:reply', decision_note = 'The contact replied, so this scheduled follow-up was withdrawn.', updated_at = ? WHERE id = ?`).run(now.toISOString(), approval.id);
    db().prepare(`UPDATE messages SET status = 'cancelled', updated_at = ? WHERE id = ? AND workspace_id = ?`).run(now.toISOString(), email.messageId, workspaceId);
    return refuse('replied', 'The contact replied, so this scheduled follow-up was withdrawn and not sent.');
  }
  if (db().prepare('SELECT 1 FROM suppression_list WHERE workspace_id = ? AND address = ?').get(workspaceId, email.to.toLowerCase())) return refuse('suppressed', `${email.to} is on the suppression list.`);
  const provider = providers.email;
  if (!provider) return refuse('no_provider', 'No email provider is configured.');
  if (sentInLastDay(workspaceId, now) >= compliance.dailyCap) return refuse('cap_reached', `This workspace reached its limit of ${compliance.dailyCap} emails in 24 hours; it will run when there is room.`);
  const prepared = prepareEmail({ workspaceId, threadId: String(message.thread_id), to: email.to, body: email.body, realDelivery: deliversRealEmail(provider) }, compliance);
  if ('refused' in prepared) return refuse('not_configured', prepared.refused);
  return {
    provider: provider.name,
    claim: at => { db().prepare(`UPDATE messages SET status = 'queued', updated_at = ? WHERE id = ? AND workspace_id = ?`).run(at, email.messageId, workspaceId); },
    perform: async () => {
      const sent = await provider.send({ ...email, body: prepared.body, from: provider.account, replyTo: prepared.replyTo, headers: prepared.headers });
      return { externalId: sent.providerMessageId, externalUrl: sent.externalUrl ?? null, simulated: sent.simulated, result: { to: email.to, from: provider.account, replyTo: prepared.replyTo, sentBody: prepared.body, unsubscribeUrl: prepared.unsubscribeUrl } };
    },
    succeeded: (result, finished) => {
      try {
        db().prepare(`UPDATE messages SET status = 'sent', from_address = ?, provider = ?, provider_message_id = ?, simulated = ?, sent_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`)
          .run(provider.account, provider.name, result.externalId, result.simulated ? 1 : 0, finished, finished, email.messageId, workspaceId);
        return null;
      } catch (failure) {
        // The address was suppressed while the provider call ran; the provider already accepted it, so record that truthfully.
        return failure instanceof Error && /SUPPRESSED_RECIPIENT/.test(failure.message) ? 'Sent, but the recipient was suppressed while sending.' : (failure instanceof Error ? failure.message : 'The message could not be updated.');
      }
    },
    failed: finished => { db().prepare(`UPDATE messages SET status = 'failed', updated_at = ? WHERE id = ? AND workspace_id = ?`).run(finished, email.messageId, workspaceId); },
  };
}

function publishAction(workspaceId: string, approval: ApprovalRequest, providers: ExecutorProviders): Refusal | Action {
  const payload = approval.payload as { opportunityId?: string; luma?: LumaEventPayload };
  if (typeof payload.opportunityId !== 'string' || !payload.luma) return refuse('payload_changed', 'The approved payload is not a complete event page.');
  // The page may only publish what is still confirmed: rebuild it from the current draft and compare.
  const facts = confirmedFacts(workspaceId, payload.opportunityId);
  const rebuilt = facts ? buildLumaPayload(facts, { visibility: payload.luma.visibility }) : null;
  if (!rebuilt?.ok) return refuse('payload_changed', `The event details are no longer confirmed${rebuilt && !rebuilt.ok ? ` (missing ${rebuilt.missing.join(', ')})` : ''}.`);
  if (canonicalJson(rebuilt.payload) !== canonicalJson(payload.luma)) return refuse('payload_changed', 'The event details changed after approval; approve the new version instead.');
  const provider = providers.luma;
  if (!provider) return refuse('no_provider', 'No Luma calendar is connected (set LUMA_API_KEY).');
  return {
    provider: provider.name,
    claim: () => undefined,
    perform: async () => {
      const created = await provider.createEvent(payload.luma!);
      return { externalId: created.eventId, externalUrl: created.url, simulated: created.simulated, result: { calendar: provider.account, name: payload.luma!.name, startAt: payload.luma!.start_at } };
    },
    succeeded: (result, finished) => {
      recordTaskEvent(workspaceId, approval.taskId, {
        role: 'system', kind: result.simulated ? 'executor.publish_simulated' : 'executor.published', opportunityId: approval.opportunityId,
        message: result.simulated ? `The approved event page ran with the demo Luma provider; nothing was published.` : `The approved event page is live on Luma${result.externalUrl ? `: ${result.externalUrl}` : ''}.`,
        metadata: { approvalId: approval.id, externalId: result.externalId, externalUrl: result.externalUrl, simulated: result.simulated, finishedAt: finished },
      });
      return null;
    },
    failed: () => undefined,
  };
}

function socialAction(workspaceId: string, approval: ApprovalRequest, providers: ExecutorProviders): Refusal | Action {
  const payload = approval.payload as { campaignAssetId?: string; channel?: string; title?: string; body?: string };
  if (typeof payload.campaignAssetId !== 'string' || typeof payload.body !== 'string') return refuse('payload_changed', 'The approved payload is not a complete asset.');
  const asset = db().prepare('SELECT * FROM campaign_assets WHERE id = ? AND workspace_id = ? AND approval_id = ?').get(payload.campaignAssetId, workspaceId, approval.id) as Row | undefined;
  if (!asset) return refuse('payload_changed', 'The asset changed or was replaced after approval.');
  const content = JSON.parse(String(asset.content_json)) as { title: string; body: string };
  if (content.body !== payload.body || content.title !== payload.title) return refuse('payload_changed', 'The asset copy changed after approval; approve the new version instead.');
  const provider = providers.social;
  if (!provider) return refuse('no_provider', 'Social API posting is switched on but no posting adapter exists yet; turn SOCIAL_API_POSTING off to use copy-ready reminders.');
  const assetId = String(asset.id);
  return {
    provider: provider.name,
    claim: () => undefined,
    perform: async () => {
      const result = await provider.publish({ channel: String(payload.channel), title: String(payload.title), body: payload.body! });
      return { externalId: null, externalUrl: null, simulated: false, result: { ...result, channel: payload.channel } };
    },
    succeeded: (_result, finished) => {
      db().prepare(`UPDATE campaign_assets SET status = 'done', updated_at = ? WHERE id = ?`).run(finished, assetId);
      recordTaskEvent(workspaceId, approval.taskId, {
        role: 'system', kind: 'campaign.asset_ready', opportunityId: approval.opportunityId,
        message: `It is time to post "${String(payload.title)}" on ${String(payload.channel)}. The approved copy is ready to paste; the app did not post it.`,
        metadata: { approvalId: approval.id, campaignAssetId: assetId, channel: payload.channel, mode: 'copy_ready' },
      });
      return null;
    },
    failed: finished => { db().prepare(`UPDATE campaign_assets SET status = 'failed', updated_at = ? WHERE id = ?`).run(finished, assetId); },
  };
}

/** Checks that must all pass before anything runs. Call inside a transaction. */
function preflight(workspaceId: string, approval: ApprovalRequest, providers: ExecutorProviders, now: Date, compliance: ComplianceConfig): Refusal | Action {
  if (approval.status !== 'approved') return refuse('not_approved', `This request is ${approval.status}; only an approved request can run.`);
  if (approval.expiresAt <= now.toISOString()) {
    db().prepare(`UPDATE approval_requests SET status = 'expired', updated_at = ? WHERE id = ?`).run(now.toISOString(), approval.id);
    return refuse('expired', 'The approval expired before it ran.');
  }
  if (approval.scheduledFor && approval.scheduledFor > now.toISOString()) return refuse('scheduled', `This request is scheduled for ${approval.scheduledFor}.`);
  if (payloadHash(approval.payload) !== approval.payloadHash) return refuse('payload_changed', 'The stored payload no longer matches what was approved.');
  if (approval.kind === 'send_email') return emailAction(workspaceId, approval, providers, now, compliance);
  if (approval.kind === 'publish_event') return publishAction(workspaceId, approval, providers);
  return socialAction(workspaceId, approval, providers);
}

/**
 * Run one approved request. Running it again returns the first execution
 * (approval_id is unique in executions), so it can never act twice.
 */
export async function executeApproval(workspaceId: string, approvalId: string, options: { providers: ExecutorProviders; now?: () => Date; compliance?: ComplianceConfig }): Promise<ExecuteOutcome> {
  const clock = options.now ?? (() => new Date());
  const compliance = options.compliance ?? complianceFromEnv();
  const claimed = withTransaction((): ExecuteOutcome | { approval: ApprovalRequest; executionId: string; action: Action } => {
    const record = db().prepare('SELECT * FROM approval_requests WHERE id = ? AND workspace_id = ?').get(approvalId, workspaceId) as Row | undefined;
    if (!record) throw new WorkspaceNotFound('Approval request was not found in this workspace.');
    const existing = readExecution(workspaceId, approvalId);
    if (existing) return { outcome: 'already_executed', execution: existing };
    const approval = mapApproval(record);
    const now = clock();
    const action = preflight(workspaceId, approval, options.providers, now, compliance);
    if ('outcome' in action) return action;
    const executionId = `execution_${randomUUID()}`;
    db().prepare(`INSERT INTO executions(id, workspace_id, approval_id, kind, provider, status, simulated, started_at) VALUES(?, ?, ?, ?, ?, 'running', 0, ?)`)
      .run(executionId, workspaceId, approvalId, approval.kind, action.provider, now.toISOString());
    action.claim(now.toISOString());
    return { approval, executionId, action };
  });
  if ('outcome' in claimed) return claimed;

  let result: ActionResult | null = null;
  let error: string | null = null;
  try { result = await claimed.action.perform(); }
  catch (failure) { error = failure instanceof Error ? failure.message.slice(0, 500) : 'The provider refused the request.'; }

  return withTransaction(() => {
    const finished = clock().toISOString();
    if (result) {
      const note = claimed.action.succeeded(result, finished);
      db().prepare(`UPDATE executions SET status = 'succeeded', simulated = ?, external_id = ?, external_url = ?, result_json = ?, error = ?, finished_at = ? WHERE id = ?`)
        .run(result.simulated ? 1 : 0, result.externalId, result.externalUrl, JSON.stringify(result.result), note, finished, claimed.executionId);
      db().prepare(`UPDATE approval_requests SET status = 'executed', updated_at = ? WHERE id = ?`).run(finished, approvalId);
      return { outcome: 'executed', execution: mapExecution(db().prepare('SELECT * FROM executions WHERE id = ?').get(claimed.executionId) as Row) };
    }
    claimed.action.failed(finished);
    db().prepare(`UPDATE executions SET status = 'failed', error = ?, finished_at = ? WHERE id = ?`).run(error, finished, claimed.executionId);
    db().prepare(`UPDATE approval_requests SET status = 'failed', updated_at = ? WHERE id = ?`).run(finished, approvalId);
    return { outcome: 'failed', execution: mapExecution(db().prepare('SELECT * FROM executions WHERE id = ?').get(claimed.executionId) as Row) };
  });
}

/** Run every approved, due request in a workspace (the scheduler calls this). */
export async function executeDueApprovals(workspaceId: string, options: { providers: ExecutorProviders; now?: () => Date; limit?: number; compliance?: ComplianceConfig }): Promise<Array<{ approvalId: string; result: ExecuteOutcome }>> {
  const clock = options.now ?? (() => new Date());
  const due = db().prepare(`SELECT a.id FROM approval_requests a LEFT JOIN executions e ON e.approval_id = a.id
    WHERE a.workspace_id = ? AND a.status = 'approved' AND e.id IS NULL AND (a.scheduled_for IS NULL OR a.scheduled_for <= ?) ORDER BY a.scheduled_for, a.created_at LIMIT ?`)
    .all(workspaceId, clock().toISOString(), options.limit ?? 20) as Array<{ id: string }>;
  const results: Array<{ approvalId: string; result: ExecuteOutcome }> = [];
  for (const item of due) results.push({ approvalId: String(item.id), result: await executeApproval(workspaceId, String(item.id), options) });
  return results;
}
