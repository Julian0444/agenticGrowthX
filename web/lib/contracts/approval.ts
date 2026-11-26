// Approval requests and executions. Agents propose actions; people approve the
// exact content; only the executor acts, once, and only on an unchanged payload.

export type ApprovalKind = 'send_email' | 'publish_event' | 'post_social';

/**
 * pending: waiting for a person. approved: may run (once). rejected / expired: never runs.
 * superseded: replaced by an edited request. executed / failed: the executor ran it.
 */
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'superseded' | 'executed' | 'failed';

export interface ApprovalCost {
  amount: number;
  currency: string;
}

export interface SendEmailPayload {
  /** The outbound draft this approval sends. */
  messageId: string;
  to: string;
  subject: string;
  body: string;
}

export interface ApprovalRequest {
  id: string;
  projectId: string | null;
  opportunityId: string | null;
  taskId: string | null;
  kind: ApprovalKind;
  /** The exact content a person approves. */
  payload: Record<string, unknown>;
  /** SHA-256 of the canonical payload; the executor refuses if it no longer matches. */
  payloadHash: string;
  summary: string;
  recipient: string | null;
  channel: string;
  /** The account the action would use, such as the sending mailbox. */
  account: string;
  cost: ApprovalCost | null;
  status: ApprovalStatus;
  requestedBy: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  supersedesId: string | null;
  /** When an approved action should run; null runs it right away. */
  scheduledFor: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface RequestApprovalInput {
  kind: ApprovalKind;
  payload: Record<string, unknown>;
  summary: string;
  recipient?: string | null;
  channel: string;
  account: string;
  cost?: ApprovalCost | null;
  requestedBy: string;
  projectId?: string | null;
  opportunityId?: string | null;
  taskId?: string | null;
  scheduledFor?: string | null;
  /** Defaults to seven days after the request. */
  expiresAt?: string;
  supersedesId?: string | null;
}

export type ExecutionStatus = 'running' | 'succeeded' | 'failed';

export interface ExecutionRecord {
  id: string;
  approvalId: string;
  kind: ApprovalKind;
  provider: string;
  status: ExecutionStatus;
  /** True when a fake or demo provider ran it: nothing reached anyone. */
  simulated: boolean;
  externalId: string | null;
  externalUrl: string | null;
  result: Record<string, unknown> | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export type ExecuteOutcome =
  | { outcome: 'executed'; execution: ExecutionRecord }
  | { outcome: 'already_executed'; execution: ExecutionRecord }
  | { outcome: 'refused'; reason: 'not_approved' | 'expired' | 'payload_changed' | 'scheduled' | 'suppressed' | 'no_provider' | 'cap_reached' | 'not_configured' | 'replied'; detail: string }
  | { outcome: 'failed'; execution: ExecutionRecord };
