import type { ApprovalRequest, ExecuteOutcome } from '../../contracts/approval';
import { database as db, transaction as withTransaction } from '@growthx/storage';
import { applyRevision, ApprovalStateError, decideApproval, listApprovals, readApproval, readExecution } from '../approvals/store';
import { executeApproval, type ExecutorProviders } from './executor';
import { courseModeEnabled, type Env } from '../course-mode';
import { emailProviderForWorkspace } from './providers/email';
import { FakeEmailProvider } from './providers/fake';
import { FakeLumaProvider, lumaProviderFromEnv } from './providers/luma';
import { CopyReadySocialProvider, socialProviderFromEnv } from './providers/social';

// Request handling shared by the Next.js routes and the Cloudflare worker. A
// decision is made by a signed-in person; an approved request that is due runs
// right away through the executor, which re-checks everything itself.

/**
 * The workspace's connected mailbox, else the deployment provider. A misconfiguration means no provider, never a guess.
 * In course mode (the default) every provider is a simulated one, so no keys or connected mailbox can reach the outside world.
 */
export function providersFor(workspaceId: string, env: Env = process.env): ExecutorProviders {
  if (courseModeEnabled(env)) {
    return { email: new FakeEmailProvider(env.EMAIL_FROM?.trim() || undefined), luma: new FakeLumaProvider(), social: new CopyReadySocialProvider() };
  }
  let email: ExecutorProviders['email'] = null;
  try { email = emailProviderForWorkspace(workspaceId, env); } catch { email = null; }
  return { email, luma: lumaProviderFromEnv(env), social: socialProviderFromEnv(env) };
}

export function listApprovalsForRequest(workspaceId: string, status?: string | null) {
  const allowed = ['pending', 'approved', 'rejected', 'expired', 'superseded', 'executed', 'failed'];
  const approvals = listApprovals(workspaceId, status && allowed.includes(status) ? { status: status as ApprovalRequest['status'] } : {});
  return approvals.map(approval => ({ ...approval, execution: readExecution(workspaceId, approval.id) }));
}

export async function decideFromRequest(workspaceId: string, approvalId: string, body: Record<string, unknown>, decidedBy: string, providers: ExecutorProviders = providersFor(workspaceId)): Promise<{ approval: ApprovalRequest; execution: ExecuteOutcome | null }> {
  const decision = body.decision;
  if (decision !== 'approved' && decision !== 'rejected') throw new TypeError('Choose approve or reject.');
  const note = typeof body.note === 'string' && body.note.trim() ? body.note.slice(0, 1_000) : null;
  const { approval } = decideApproval(workspaceId, approvalId, { decision, decidedBy, note });
  if (approval.status !== 'approved' || (approval.scheduledFor && approval.scheduledFor > new Date().toISOString())) return { approval, execution: null };
  const execution = await executeApproval(workspaceId, approvalId, { providers });
  return { approval: readApproval(workspaceId, approvalId), execution };
}

/**
 * A person edits a pending email before approving it: the draft is updated and
 * the request is replaced by a new pending one whose hash covers the edit. The
 * old request can no longer run.
 */
export function reviseFromRequest(workspaceId: string, approvalId: string, body: Record<string, unknown>, revisedBy: string): ApprovalRequest {
  const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
  const text = typeof body.body === 'string' ? body.body.trim() : '';
  if (subject.length < 3 || subject.length > 300) throw new TypeError('The subject needs 3 to 300 characters.');
  if (text.length < 10 || text.length > 20_000) throw new TypeError('The email needs 10 to 20,000 characters.');
  return withTransaction(() => {
    const approval = readApproval(workspaceId, approvalId);
    if (approval.kind !== 'send_email') throw new ApprovalStateError('Only emails can be edited here.');
    if (approval.status !== 'pending') throw new ApprovalStateError(`A ${approval.status} request cannot be edited.`);
    const messageId = String(approval.payload.messageId ?? '');
    const message = db().prepare(`SELECT * FROM messages WHERE id = ? AND workspace_id = ? AND direction = 'outbound' AND status = 'draft'`).get(messageId, workspaceId) as Record<string, unknown> | undefined;
    if (!message) throw new ApprovalStateError('The draft behind this request is no longer editable.');
    db().prepare('UPDATE messages SET subject = ?, body = ?, updated_at = ? WHERE id = ?').run(subject, text, new Date().toISOString(), messageId);
    return applyRevision(workspaceId, approvalId, { payload: { messageId, to: String(message.to_address), subject, body: text }, revisedBy });
  });
}

export { ApprovalStateError };
