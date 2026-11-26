import { createHash, randomUUID } from 'node:crypto';
import { database as db, transaction as withTransaction } from '@growthx/storage';
import type { ApprovalCost, ApprovalKind, ApprovalRequest, ApprovalStatus, ExecutionRecord, RequestApprovalInput } from '../../contracts/approval';
import type { FireTriggerResult } from '../../contracts/trigger';
import { approvalDecidedTrigger } from '../pipeline/triggers';
import { applyTrigger, WorkspaceNotFound } from '../workspace/repository';

// Approval requests: agents and code paths propose an action with its exact
// payload; a person approves or rejects it. This module never performs the
// action and holds no provider credentials; that is the executor's job.

const KINDS: ApprovalKind[] = ['send_email', 'publish_event', 'post_social'];
const DEFAULT_TTL_MS = 7 * 86_400_000;
const MAX_PAYLOAD = 40_000;

export class ApprovalStateError extends Error {
  readonly code = 'APPROVAL_STATE';
}

type Row = Record<string, unknown>;
const text = (record: Row, key: string) => record[key] == null ? null : String(record[key]);
const id = () => `approval_${randomUUID()}`;

function requireWorkspace(workspaceId: string): void {
  if (!db().prepare('SELECT 1 FROM workspaces WHERE id = ?').get(workspaceId)) throw new WorkspaceNotFound('Workspace was not found.');
}

/** JSON with object keys sorted at every level, so equal payloads hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().filter(key => (value as Record<string, unknown>)[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function payloadHash(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

export function mapApproval(record: Row): ApprovalRequest {
  return {
    id: String(record.id), projectId: text(record, 'project_id'), opportunityId: text(record, 'opportunity_id'), taskId: text(record, 'task_id'),
    kind: record.kind as ApprovalKind, payload: JSON.parse(String(record.payload_json)) as Record<string, unknown>, payloadHash: String(record.payload_hash),
    summary: String(record.summary), recipient: text(record, 'recipient'), channel: String(record.channel), account: String(record.account),
    cost: record.cost_json ? JSON.parse(String(record.cost_json)) as ApprovalCost : null, status: record.status as ApprovalStatus,
    requestedBy: String(record.requested_by), decidedBy: text(record, 'decided_by'), decidedAt: text(record, 'decided_at'), decisionNote: text(record, 'decision_note'),
    supersedesId: text(record, 'supersedes_id'), scheduledFor: text(record, 'scheduled_for'), expiresAt: String(record.expires_at),
    createdAt: String(record.created_at), updatedAt: String(record.updated_at),
  };
}

export function mapExecution(record: Row): ExecutionRecord {
  return {
    id: String(record.id), approvalId: String(record.approval_id), kind: record.kind as ApprovalKind, provider: String(record.provider),
    status: record.status as ExecutionRecord['status'], simulated: Number(record.simulated) === 1, externalId: text(record, 'external_id'),
    externalUrl: text(record, 'external_url'), result: record.result_json ? JSON.parse(String(record.result_json)) as Record<string, unknown> : null,
    error: text(record, 'error'), startedAt: String(record.started_at), finishedAt: text(record, 'finished_at'),
  };
}

function shortText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${field} is required.`);
  if (value.length > max) throw new TypeError(`${field} must be at most ${max} characters.`);
  return value.trim();
}

function isoTime(value: string, field: string): string {
  if (Number.isNaN(Date.parse(value))) throw new TypeError(`${field} must be a date and time.`);
  return new Date(value).toISOString();
}

/** requestApproval without its own transaction, for callers already inside one. */
export function insertApprovalRequest(workspaceId: string, input: RequestApprovalInput, now: Date = new Date()): ApprovalRequest {
  if (!KINDS.includes(input.kind)) throw new TypeError('Unknown approval kind.');
  if (!input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) throw new TypeError('An approval needs an object payload.');
  const payloadJson = canonicalJson(input.payload);
  if (payloadJson.length > MAX_PAYLOAD) throw new TypeError('The approval payload is too large.');
  if (input.cost && (!Number.isFinite(input.cost.amount) || input.cost.amount < 0 || !/^[A-Z]{3}$/.test(input.cost.currency))) throw new TypeError('Cost needs a non-negative amount and a three-letter currency.');
  for (const [table, value] of [['projects', input.projectId], ['opportunities', input.opportunityId]] as const) {
    if (value && !db().prepare(`SELECT 1 FROM ${table} WHERE id = ? AND workspace_id = ?`).get(value, workspaceId)) throw new WorkspaceNotFound(`The ${table === 'projects' ? 'project' : 'opportunity'} was not found in this workspace.`);
  }
  if (input.kind === 'send_email' && input.recipient && db().prepare('SELECT 1 FROM suppression_list WHERE workspace_id = ? AND address = ?').get(workspaceId, input.recipient.trim().toLowerCase())) {
    throw new ApprovalStateError(`${input.recipient} is on the suppression list; no email to it can be requested.`);
  }
  const timestamp = now.toISOString();
  const expiresAt = input.expiresAt ? isoTime(input.expiresAt, 'expiresAt') : new Date(now.getTime() + DEFAULT_TTL_MS).toISOString();
  if (expiresAt <= timestamp) throw new TypeError('An approval must expire in the future.');
  const approvalId = id();
  db().prepare(`INSERT INTO approval_requests(id, workspace_id, project_id, opportunity_id, task_id, kind, payload_json, payload_hash, summary, recipient, channel, account, cost_json, status,
    requested_by, decided_by, decided_at, decision_note, supersedes_id, scheduled_for, expires_at, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)`)
    .run(approvalId, workspaceId, input.projectId ?? null, input.opportunityId ?? null, input.taskId ?? null, input.kind, payloadJson, payloadHash(input.payload),
      shortText(input.summary, 'summary', 500), input.recipient ? shortText(input.recipient, 'recipient', 320).toLowerCase() : null, shortText(input.channel, 'channel', 40),
      shortText(input.account, 'account', 320), input.cost ? JSON.stringify(input.cost) : null, shortText(input.requestedBy, 'requestedBy', 80), input.supersedesId ?? null,
      input.scheduledFor ? isoTime(input.scheduledFor, 'scheduledFor') : null, expiresAt, timestamp, timestamp);
  return mapApproval(db().prepare('SELECT * FROM approval_requests WHERE id = ?').get(approvalId) as Row);
}

export function requestApproval(workspaceId: string, input: RequestApprovalInput, now: Date = new Date()): ApprovalRequest {
  requireWorkspace(workspaceId);
  return withTransaction(() => insertApprovalRequest(workspaceId, input, now));
}

export function readApproval(workspaceId: string, approvalId: string): ApprovalRequest {
  requireWorkspace(workspaceId);
  const record = db().prepare('SELECT * FROM approval_requests WHERE id = ? AND workspace_id = ?').get(approvalId, workspaceId) as Row | undefined;
  if (!record) throw new WorkspaceNotFound('Approval request was not found in this workspace.');
  return mapApproval(record);
}

export function listApprovals(workspaceId: string, filter: { status?: ApprovalStatus; projectId?: string } = {}): ApprovalRequest[] {
  requireWorkspace(workspaceId);
  return (db().prepare(`SELECT * FROM approval_requests WHERE workspace_id = ? AND (? IS NULL OR status = ?) AND (? IS NULL OR project_id = ?) ORDER BY created_at DESC, rowid DESC LIMIT 200`)
    .all(workspaceId, filter.status ?? null, filter.status ?? null, filter.projectId ?? null, filter.projectId ?? null) as Row[]).map(mapApproval);
}

export function readExecution(workspaceId: string, approvalId: string): ExecutionRecord | null {
  const record = db().prepare('SELECT * FROM executions WHERE approval_id = ? AND workspace_id = ?').get(approvalId, workspaceId) as Row | undefined;
  return record ? mapExecution(record) : null;
}

function wake(workspaceId: string, approval: ApprovalRequest, decision: 'approved' | 'rejected' | 'expired'): FireTriggerResult | null {
  if (!approval.projectId) return null;
  return applyTrigger(workspaceId, approvalDecidedTrigger({ projectId: approval.projectId, approvalId: approval.id, decision }));
}

/**
 * A person approves or rejects a pending request. An expired request is
 * marked expired instead. Approval only permits the executor to run it later.
 */
export function decideApproval(workspaceId: string, approvalId: string, input: { decision: 'approved' | 'rejected'; decidedBy: string; note?: string | null }, now: Date = new Date()): { approval: ApprovalRequest; trigger: FireTriggerResult | null } {
  requireWorkspace(workspaceId);
  if (input.decision !== 'approved' && input.decision !== 'rejected') throw new TypeError('Decision must be approved or rejected.');
  const decidedBy = shortText(input.decidedBy, 'decidedBy', 120);
  return withTransaction(() => {
    const approval = readApproval(workspaceId, approvalId);
    if (approval.status !== 'pending') throw new ApprovalStateError(`This request is already ${approval.status}.`);
    const timestamp = now.toISOString();
    if (approval.expiresAt <= timestamp) {
      db().prepare(`UPDATE approval_requests SET status = 'expired', updated_at = ? WHERE id = ?`).run(timestamp, approvalId);
      const expired = readApproval(workspaceId, approvalId);
      return { approval: expired, trigger: wake(workspaceId, expired, 'expired') };
    }
    db().prepare(`UPDATE approval_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ? WHERE id = ? AND status = 'pending'`)
      .run(input.decision, decidedBy, timestamp, input.note ? shortText(input.note, 'note', 1_000) : null, timestamp, approvalId);
    // A campaign asset follows its approval: approved assets wait for their time; rejected ones are dropped.
    db().prepare(`UPDATE campaign_assets SET status = ?, updated_at = ? WHERE workspace_id = ? AND approval_id = ?`).run(input.decision === 'approved' ? 'approved' : 'cancelled', timestamp, workspaceId, approvalId);
    const decided = readApproval(workspaceId, approvalId);
    return { approval: decided, trigger: wake(workspaceId, decided, input.decision) };
  });
}

/**
 * Edit a pending or approved request: the old one is superseded and a new
 * pending request with the edited payload (and a new hash) replaces it.
 * Executed requests cannot be edited.
 */
export function reviseApproval(workspaceId: string, approvalId: string, input: { payload: Record<string, unknown>; summary?: string; revisedBy: string }, now: Date = new Date()): ApprovalRequest {
  requireWorkspace(workspaceId);
  return withTransaction(() => applyRevision(workspaceId, approvalId, input, now));
}

/** reviseApproval without its own transaction, for callers already inside one. */
export function applyRevision(workspaceId: string, approvalId: string, input: { payload: Record<string, unknown>; summary?: string; revisedBy: string }, now: Date = new Date()): ApprovalRequest {
  const approval = readApproval(workspaceId, approvalId);
  if (approval.status !== 'pending' && approval.status !== 'approved') throw new ApprovalStateError(`A ${approval.status} request cannot be edited.`);
  if (readExecution(workspaceId, approvalId)) throw new ApprovalStateError('This request has already run.');
  db().prepare(`UPDATE approval_requests SET status = 'superseded', updated_at = ? WHERE id = ?`).run(now.toISOString(), approvalId);
  return insertApprovalRequest(workspaceId, {
    kind: approval.kind, payload: input.payload, summary: input.summary ?? approval.summary, recipient: approval.recipient, channel: approval.channel, account: approval.account,
    cost: approval.cost, requestedBy: `edit:${shortText(input.revisedBy, 'revisedBy', 80)}`, projectId: approval.projectId, opportunityId: approval.opportunityId,
    taskId: approval.taskId, scheduledFor: approval.scheduledFor, supersedesId: approval.id,
  }, now);
}

/** Mark pending requests past their expiry as expired. Returns how many. */
export function expireApprovals(workspaceId: string, now: Date = new Date()): number {
  requireWorkspace(workspaceId);
  return withTransaction(() => {
    const due = (db().prepare(`SELECT * FROM approval_requests WHERE workspace_id = ? AND status = 'pending' AND expires_at <= ?`).all(workspaceId, now.toISOString()) as Row[]).map(mapApproval);
    for (const approval of due) {
      db().prepare(`UPDATE approval_requests SET status = 'expired', updated_at = ? WHERE id = ?`).run(now.toISOString(), approval.id);
      wake(workspaceId, approval, 'expired');
    }
    return due.length;
  });
}
