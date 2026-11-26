import { randomUUID } from 'node:crypto';
import { database as db, transaction as withTransaction } from '@growthx/storage';
import type { ApprovalRequest, ExecuteOutcome, SendEmailPayload } from '../../contracts/approval';
import { mapApproval, mapExecution, payloadHash, readExecution } from '../approvals/store';
import { WorkspaceNotFound } from '../workspace/repository';
import { complianceFromEnv, prepareEmail, sentInLastDay, type ComplianceConfig, type PreparedEmail } from './compliance';
import { deliversRealEmail, type EmailProvider } from './providers/email';

// The only code that acts on the outside world. It runs an approval request
// once, and only when: a person approved it, it has not expired, it is due,
// and the stored payload still hashes to what was approved (for email, the
// draft must also still match it and the recipient must not be suppressed).
// Agents cannot import this module (see tests/import-boundary.test.ts).

export interface ExecutorProviders {
  email?: EmailProvider | null;
}

type Row = Record<string, unknown>;

function refuse(reason: Extract<ExecuteOutcome, { outcome: 'refused' }>['reason'], detail: string): ExecuteOutcome {
  return { outcome: 'refused', reason, detail };
}

function sendEmailPayload(approval: ApprovalRequest): SendEmailPayload | null {
  const payload = approval.payload as Partial<SendEmailPayload>;
  return typeof payload.messageId === 'string' && typeof payload.to === 'string' && typeof payload.subject === 'string' && typeof payload.body === 'string'
    ? { messageId: payload.messageId, to: payload.to, subject: payload.subject, body: payload.body } : null;
}

/** Checks that must all pass before anything runs. Call inside a transaction. */
function preflight(workspaceId: string, approval: ApprovalRequest, providers: ExecutorProviders, now: Date, compliance: ComplianceConfig): ExecuteOutcome | { ok: true; provider: string; prepared: PreparedEmail } {
  if (approval.status !== 'approved') return refuse('not_approved', `This request is ${approval.status}; only an approved request can run.`);
  if (approval.expiresAt <= now.toISOString()) {
    db().prepare(`UPDATE approval_requests SET status = 'expired', updated_at = ? WHERE id = ?`).run(now.toISOString(), approval.id);
    return refuse('expired', 'The approval expired before it ran.');
  }
  if (approval.scheduledFor && approval.scheduledFor > now.toISOString()) return refuse('scheduled', `This request is scheduled for ${approval.scheduledFor}.`);
  if (payloadHash(approval.payload) !== approval.payloadHash) return refuse('payload_changed', 'The stored payload no longer matches what was approved.');
  if (approval.kind !== 'send_email') return refuse('no_provider', `Nothing can run ${approval.kind} yet.`);
  const email = sendEmailPayload(approval);
  if (!email) return refuse('payload_changed', 'The approved payload is not a complete email.');
  const message = db().prepare(`SELECT * FROM messages WHERE id = ? AND workspace_id = ? AND direction = 'outbound'`).get(email.messageId, workspaceId) as Row | undefined;
  if (!message || String(message.to_address) !== email.to || String(message.subject) !== email.subject || String(message.body) !== email.body) {
    return refuse('payload_changed', 'The draft changed after it was approved; approve the new version instead.');
  }
  if (!['draft', 'queued'].includes(String(message.status))) return refuse('not_approved', `The draft is ${String(message.status)} and cannot be sent.`);
  if (db().prepare('SELECT 1 FROM suppression_list WHERE workspace_id = ? AND address = ?').get(workspaceId, email.to.toLowerCase())) {
    return refuse('suppressed', `${email.to} is on the suppression list.`);
  }
  if (!providers.email) return refuse('no_provider', 'No email provider is configured.');
  if (sentInLastDay(workspaceId, now) >= compliance.dailyCap) return refuse('cap_reached', `This workspace reached its limit of ${compliance.dailyCap} emails in 24 hours; it will run when there is room.`);
  const prepared = prepareEmail({ workspaceId, threadId: String(message.thread_id), to: email.to, body: email.body, realDelivery: deliversRealEmail(providers.email) }, compliance);
  if ('refused' in prepared) return refuse('not_configured', prepared.refused);
  return { ok: true, provider: providers.email.name, prepared };
}

/**
 * Run one approved request. Running it again returns the first execution
 * (approval_id is unique in executions), so it can never act twice.
 */
export async function executeApproval(workspaceId: string, approvalId: string, options: { providers: ExecutorProviders; now?: () => Date; compliance?: ComplianceConfig }): Promise<ExecuteOutcome> {
  const clock = options.now ?? (() => new Date());
  const compliance = options.compliance ?? complianceFromEnv();
  const claimed = withTransaction((): ExecuteOutcome | { approval: ApprovalRequest; executionId: string; prepared: PreparedEmail } => {
    const record = db().prepare('SELECT * FROM approval_requests WHERE id = ? AND workspace_id = ?').get(approvalId, workspaceId) as Row | undefined;
    if (!record) throw new WorkspaceNotFound('Approval request was not found in this workspace.');
    const existing = readExecution(workspaceId, approvalId);
    if (existing) return { outcome: 'already_executed', execution: existing };
    const approval = mapApproval(record);
    const now = clock();
    const check = preflight(workspaceId, approval, options.providers, now, compliance);
    if (!('ok' in check)) return check;
    const executionId = `execution_${randomUUID()}`;
    db().prepare(`INSERT INTO executions(id, workspace_id, approval_id, kind, provider, status, simulated, started_at) VALUES(?, ?, ?, ?, ?, 'running', 0, ?)`)
      .run(executionId, workspaceId, approvalId, approval.kind, check.provider, now.toISOString());
    db().prepare(`UPDATE messages SET status = 'queued', updated_at = ? WHERE id = ? AND workspace_id = ?`).run(now.toISOString(), (approval.payload as unknown as SendEmailPayload).messageId, workspaceId);
    return { approval, executionId, prepared: check.prepared };
  });
  if ('outcome' in claimed) return claimed;

  const email = claimed.approval.payload as unknown as SendEmailPayload;
  const provider = options.providers.email!;
  let result: Awaited<ReturnType<EmailProvider['send']>> | null = null;
  let error: string | null = null;
  const { prepared } = claimed;
  try { result = await provider.send({ ...email, body: prepared.body, from: provider.account, replyTo: prepared.replyTo, headers: prepared.headers }); }
  catch (failure) { error = failure instanceof Error ? failure.message.slice(0, 500) : 'The provider refused the message.'; }

  return withTransaction(() => {
    const finished = clock().toISOString();
    if (result) {
      try {
        db().prepare(`UPDATE messages SET status = 'sent', from_address = ?, provider = ?, provider_message_id = ?, simulated = ?, sent_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`)
          .run(provider.account, provider.name, result.providerMessageId, result.simulated ? 1 : 0, finished, finished, email.messageId, workspaceId);
      } catch (failure) {
        // The address was suppressed while the provider call ran; the provider already accepted it, so record that truthfully.
        error = failure instanceof Error && /SUPPRESSED_RECIPIENT/.test(failure.message) ? 'Sent, but the recipient was suppressed while sending.' : (failure instanceof Error ? failure.message : 'The message could not be updated.');
      }
      db().prepare(`UPDATE executions SET status = 'succeeded', simulated = ?, external_id = ?, external_url = ?, result_json = ?, error = ?, finished_at = ? WHERE id = ?`)
        .run(result.simulated ? 1 : 0, result.providerMessageId, result.externalUrl ?? null, JSON.stringify({ to: email.to, from: provider.account, replyTo: prepared.replyTo, sentBody: prepared.body, unsubscribeUrl: prepared.unsubscribeUrl }), error, finished, claimed.executionId);
      db().prepare(`UPDATE approval_requests SET status = 'executed', updated_at = ? WHERE id = ?`).run(finished, approvalId);
      return { outcome: 'executed', execution: mapExecution(db().prepare('SELECT * FROM executions WHERE id = ?').get(claimed.executionId) as Row) };
    }
    db().prepare(`UPDATE messages SET status = 'failed', updated_at = ? WHERE id = ? AND workspace_id = ?`).run(finished, email.messageId, workspaceId);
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
