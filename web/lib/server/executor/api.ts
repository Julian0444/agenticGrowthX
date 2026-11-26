import type { ApprovalRequest, ExecuteOutcome } from '../../contracts/approval';
import { ApprovalStateError, decideApproval, listApprovals, readApproval, readExecution } from '../approvals/store';
import { executeApproval, type ExecutorProviders } from './executor';
import { emailProviderForWorkspace } from './providers/email';

// Request handling shared by the Next.js routes and the Cloudflare worker. A
// decision is made by a signed-in person; an approved request that is due runs
// right away through the executor, which re-checks everything itself.

/** The workspace's connected mailbox, else the deployment provider. A misconfiguration means no provider, never a guess. */
export function providersFor(workspaceId: string): ExecutorProviders {
  try { return { email: emailProviderForWorkspace(workspaceId) }; } catch { return { email: null }; }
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

export { ApprovalStateError };
