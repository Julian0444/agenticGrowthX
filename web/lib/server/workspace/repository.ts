import { database as db, transaction as withTransaction } from '@growthx/storage';
import { stubModelEnabled } from '../agents/stub-model-client';
import { providerStatus } from '../agents/model-providers';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { ResearchBrief } from '@/lib/contracts/event-gtm';
import type {
  AgentRun,
  AgentTask,
  AgentTimelineEvent,
  AgentTaskStatus,
  EventDraftFields,
  EventDraftRecord,
  InboundReplyInput,
  OpportunityState,
  WorkspaceAgentRole,
  WorkspaceOpportunity,
  WorkspaceSnapshot,
} from '@/lib/contracts/agent-workspace';
import { AGENT_ROLES } from '@/lib/contracts/agent-workspace';
import type { CompanyBrand, EventDesignBrief } from '@/lib/contracts/company-brand';
import type { ClaimStatus, DiscoveredEventView } from '@/lib/contracts/discovery';
import type {
  AdvanceStageInput, CreateProjectInput, ExitCriteriaRegistry, ExitCriterionResult, Playbook, PlaybookKind, Project, ProjectBudget, ProjectState, ProjectStatus, StageTransition,
} from '@/lib/contracts/project';
import { TRIGGER_KINDS, type FireTriggerInput, type FireTriggerResult, type TriggerKind, type TriggerOutcome, type TriggerRecord } from '@/lib/contracts/trigger';

// Kept as 'demo-workspace' so existing Durable Object data stays reachable.
const LOCAL_WORKSPACE_ID = 'demo-workspace';
const MAX_TASK_ATTEMPTS = 4;
const MAX_TASKS_PER_RUN = 50;
const DEFAULT_LEASE_MS = 60_000;
const SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000;

export type SessionLoginMethod = 'guest' | 'demo_email';

export interface DemoSession {
  token: string;
  userId: string;
  workspaceId: string;
  expiresAt: string;
  loginMethod: SessionLoginMethod;
}

export interface ResolvedSession {
  userId: string;
  workspaceId: string;
  loginMethod: SessionLoginMethod;
  email: string | null;
  expiresAt: string;
}

export interface CreateTaskInput {
  runId: string;
  opportunityId?: string | null;
  assignedRole: WorkspaceAgentRole;
  objective: string;
  inputRefs?: string[];
  idempotencyKey?: string;
}

export interface ClaimedTask extends AgentTask {
  resumed?: boolean;
  workspaceId: string;
  leaseOwner: string;
  leaseUntil: string;
  run: AgentRun;
  brief: ResearchBrief | null;
  briefVersion: number;
  opportunity: WorkspaceOpportunity | null;
  opportunities: WorkspaceOpportunity[];
  runTasks: AgentTask[];
  runEvents: AgentTimelineEvent[];
  draft: EventDraftRecord | null;
}

export interface CreateRunInput {
  briefVersion?: number;
  /** Links the run (and its tasks) to a project in the same workspace. */
  projectId?: string | null;
  opportunityId?: string | null;
  idempotencyKey?: string;
  objective?: string;
  initialRole?: WorkspaceAgentRole;
  /** Extra references on the first task, e.g. 'request:event-action' for work the user asked for directly. */
  extraInputRefs?: string[];
}

export interface CreateOpportunityInput {
  catalogEventId?: string | null;
  title: string;
  state?: OpportunityState;
  action?: WorkspaceOpportunity['action'];
  fit?: number | null;
  rationale?: string;
  evidenceIds?: string[];
}

export type OpportunityPatch = Partial<Pick<WorkspaceOpportunity,
  'catalogEventId' | 'title' | 'state' | 'action' | 'fit' | 'rationale' | 'evidenceIds'>>;

export interface TimelineEventInput {
  runId?: string | null;
  opportunityId?: string | null;
  role: WorkspaceAgentRole | 'system';
  kind: string;
  message: string;
  metadata?: Record<string, unknown>;
}

export interface RunPatch {
  status?: AgentRun['status'];
  error?: string | null;
  opportunityId?: string | null;
}

export interface DraftRevisionInput {
  opportunityId: string;
  expectedVersion?: number;
  fields: EventDraftFields;
  updatedBy: 'user' | WorkspaceAgentRole;
}

export interface CompleteAgentTaskInput {
  workspaceId: string;
  taskId: string;
  workerId: string;
  expectedBriefVersion: number;
  result: unknown;
  resultRefs?: string[];
  events?: TimelineEventInput[];
  opportunityCreates?: CreateOpportunityInput[];
  opportunityUpdate?: { opportunityId: string; patch: OpportunityPatch };
  /** Several opportunity patches (for example, Qualifier decisions), applied in order. */
  opportunityUpdates?: Array<{ opportunityId: string; patch: OpportunityPatch }>;
  draftRevision?: DraftRevisionInput;
  nextTasks?: Array<Omit<CreateTaskInput, 'runId'> & { opportunityCreateIndex?: number }>;
  runStatus?: AgentRun['status'];
  /** The agent asked the user something: the task waits for input instead of succeeding. */
  waitForUser?: { question: string; options?: Array<{ label: string; answer: string }> };
  /** A stage move the Lead staged; re-checked and applied in this transaction. */
  stageAdvance?: { projectId: string; toStage: string; expectedStage: string; criteria: ExitCriteriaRegistry };
  /**
   * Further writes owned by other modules (for example discovered events), run
   * in this transaction after the task's own effects. Skipped for stale results.
   * Each may return timeline events to record for the run.
   */
  effects?: Array<() => TimelineEventInput[] | void>;
}

export class WorkspaceVersionConflict extends Error {
  readonly code = 'VERSION_CONFLICT';
  constructor(message = 'The record changed since it was loaded.') { super(message); }
}

export class WorkspaceNotFound extends Error {
  readonly code = 'NOT_FOUND';
  constructor(message = 'Workspace record was not found.') { super(message); }
}

function now(): string { return new Date().toISOString(); }
function id(prefix: string): string { return `${prefix}_${randomUUID()}`; }
function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}
function hashToken(token: string): string { return createHash('sha256').update(token).digest('hex'); }
function row<T>(value: unknown): T | undefined { return value as T | undefined; }
function rows<T>(value: unknown): T[] { return value as T[]; }
function requireWorkspace(workspaceId: string): void {
  const found = db().prepare('SELECT 1 FROM workspaces WHERE id = ? AND demo_mode = 1').get(workspaceId);
  if (!found) throw new WorkspaceNotFound('Demo workspace was not found.');
}
function assertText(value: string, field: string, max: number): void {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    throw new TypeError(`${field} must be a non-empty string of at most ${max} characters.`);
  }
}

function mapRun(record: Record<string, unknown>): AgentRun {
  return {
    id: String(record.id), status: record.status as AgentRun['status'],
    briefVersion: Number(record.brief_version), opportunityId: record.opportunity_id == null ? null : String(record.opportunity_id),
    projectId: record.project_id == null ? null : String(record.project_id),
    error: record.error == null ? null : String(record.error), createdAt: String(record.created_at), updatedAt: String(record.updated_at),
  };
}
function mapTask(record: Record<string, unknown>): AgentTask {
  return {
    id: String(record.id), runId: String(record.run_id), opportunityId: record.opportunity_id == null ? null : String(record.opportunity_id),
    projectId: record.project_id == null ? null : String(record.project_id),
    assignedRole: record.assigned_role as WorkspaceAgentRole, objective: String(record.objective), status: record.status as AgentTaskStatus,
    inputRefs: parseJson(record.input_refs_json, [] as string[]), resultRefs: parseJson(record.result_refs_json, [] as string[]),
    result: parseJson(record.result_json, null), attempts: Number(record.attempts), createdAt: String(record.created_at), updatedAt: String(record.updated_at),
  };
}
function mapOpportunity(record: Record<string, unknown>): WorkspaceOpportunity {
  return {
    id: String(record.id), catalogEventId: record.catalog_event_id == null ? null : String(record.catalog_event_id),
    title: String(record.title), state: record.state as OpportunityState, action: record.action as WorkspaceOpportunity['action'],
    fit: record.fit == null ? null : Number(record.fit), rationale: String(record.rationale),
    evidenceIds: parseJson(record.evidence_ids_json, [] as string[]), createdAt: String(record.created_at), updatedAt: String(record.updated_at),
  };
}
function mapEvent(record: Record<string, unknown>): AgentTimelineEvent {
  return {
    id: String(record.id), runId: String(record.run_id),
    opportunityId: record.opportunity_id == null ? null : String(record.opportunity_id), role: record.role as AgentTimelineEvent['role'],
    kind: String(record.kind), message: String(record.message), metadata: parseJson(record.metadata_json, {} as Record<string, unknown>), createdAt: String(record.created_at),
  };
}
function mapDraft(record: Record<string, unknown>): EventDraftRecord {
  return {
    id: String(record.id), opportunityId: String(record.opportunity_id), version: Number(record.version),
    fields: parseJson(record.fields_json, {} as EventDraftFields), updatedAt: String(record.updated_at), updatedBy: record.updated_by as EventDraftRecord['updatedBy'],
  };
}

function insertEvent(workspaceId: string, input: TimelineEventInput, defaultRunId?: string): AgentTimelineEvent {
  assertText(input.kind, 'kind', 80); assertText(input.message, 'message', 2000);
  const runId = input.runId ?? defaultRunId;
  if (!runId) throw new TypeError('Timeline events must belong to a run.');
  if (!db().prepare('SELECT 1 FROM runs WHERE id = ? AND workspace_id = ?').get(runId, workspaceId)) throw new WorkspaceNotFound('Event run was not found in this workspace.');
  if (input.opportunityId && !db().prepare('SELECT 1 FROM opportunities WHERE id = ? AND workspace_id = ?').get(input.opportunityId, workspaceId)) {
    throw new WorkspaceNotFound('Event opportunity was not found in this workspace.');
  }
  const metadataJson = JSON.stringify(input.metadata ?? {});
  if (metadataJson.length > 60_000) throw new TypeError('Timeline event metadata is too large.');
  const eventId = id('evt'); const createdAt = now();
  db().prepare(`INSERT INTO timeline_events(id, workspace_id, run_id, opportunity_id, role, kind, message, metadata_json, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(eventId, workspaceId, runId, input.opportunityId ?? null, input.role, input.kind, input.message,
      metadataJson, createdAt);
  return {
    id: eventId, runId, opportunityId: input.opportunityId ?? null, role: input.role,
    kind: input.kind, message: input.message, metadata: input.metadata ?? {}, createdAt,
  };
}

function insertTask(workspaceId: string, input: CreateTaskInput): AgentTask {
  assertText(input.runId, 'runId', 100); assertText(input.objective, 'objective', 2000);
  if (!(AGENT_ROLES as readonly string[]).includes(input.assignedRole)) throw new TypeError('Invalid task role.');
  const run = row<{ id: string }>(db().prepare('SELECT id FROM runs WHERE id = ? AND workspace_id = ?').get(input.runId, workspaceId));
  if (!run) throw new WorkspaceNotFound('Run was not found in this workspace.');
  if (input.opportunityId && !db().prepare('SELECT 1 FROM opportunities WHERE id = ? AND workspace_id = ?').get(input.opportunityId, workspaceId)) {
    throw new WorkspaceNotFound('Opportunity was not found in this workspace.');
  }
  if (input.idempotencyKey) {
    assertText(input.idempotencyKey, 'idempotencyKey', 200);
    const existing = row<Record<string, unknown>>(db().prepare('SELECT * FROM tasks WHERE workspace_id = ? AND idempotency_key = ?').get(workspaceId, input.idempotencyKey));
    if (existing) return mapTask(existing);
  }
  const taskCount = row<{ total: number }>(db().prepare('SELECT COUNT(*) AS total FROM tasks WHERE workspace_id = ? AND run_id = ?').get(workspaceId, input.runId));
  if ((taskCount?.total ?? 0) >= MAX_TASKS_PER_RUN) throw new TypeError('Run reached its task limit.');
  const taskId = id('task'); const createdAt = now(); const inputRefs = input.inputRefs ?? [];
  if (inputRefs.length > 40) throw new TypeError('A task may contain at most 40 input references.');
  if (inputRefs.some((ref) => typeof ref !== 'string' || ref.length > 500)) throw new TypeError('Task references must be strings of at most 500 characters.');
  db().prepare(`INSERT INTO tasks(id, workspace_id, run_id, opportunity_id, assigned_role, objective, status, input_refs_json, idempotency_key, created_at, updated_at, project_id)
    VALUES(?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, (SELECT project_id FROM runs WHERE id = ? AND workspace_id = ?))`)
    .run(taskId, workspaceId, input.runId, input.opportunityId ?? null, input.assignedRole, input.objective, JSON.stringify(inputRefs), input.idempotencyKey ?? null, createdAt, createdAt, input.runId, workspaceId);
  const created = row<Record<string, unknown>>(db().prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
  return mapTask(created!);
}

function insertOpportunity(workspaceId: string, input: CreateOpportunityInput): WorkspaceOpportunity {
  assertText(input.title, 'title', 240);
  if (input.state && !(['needs_review', 'planned', 'active', 'proposal', 'historical'] as string[]).includes(input.state)) throw new TypeError('Invalid opportunity state.');
  if (input.action && !(['attend', 'sponsor', 'speak', 'host', 'research'] as string[]).includes(input.action)) throw new TypeError('Invalid opportunity action.');
  const evidenceIds = input.evidenceIds ?? [];
  if (evidenceIds.length > 40 || evidenceIds.some((item) => typeof item !== 'string' || item.length > 500)) throw new TypeError('Opportunity evidence references are invalid.');
  if ((input.rationale ?? '').length > 2_000) throw new TypeError('Opportunity rationale is too long.');
  if (input.fit != null && !Number.isFinite(input.fit)) throw new TypeError('Opportunity fit must be finite.');
  const opportunityId = id('opp'); const timestamp = now();
  db().prepare(`INSERT INTO opportunities(id, workspace_id, catalog_event_id, title, state, action, fit, rationale, evidence_ids_json, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(opportunityId, workspaceId, input.catalogEventId ?? null, input.title, input.state ?? 'needs_review', input.action ?? 'research',
      input.fit ?? null, input.rationale ?? '', JSON.stringify(evidenceIds), timestamp, timestamp);
  return getOpportunity(workspaceId, opportunityId);
}

/** The evidence reference an opportunity carries for an event found on the web. */
export const discoveredEvidenceId = (discoveredEventId: string) => `discovered:${discoveredEventId}`;

/**
 * Make an event found on the web reviewable like any other opportunity, once.
 * Runs inside the task's commit (no transaction of its own). An event that is
 * the same edition as a catalog event already in the plan is not added twice.
 */
export function ensureDiscoveredOpportunity(workspaceId: string, input: { discoveredEventId: string; title: string; catalogEditionId: string | null; action: WorkspaceOpportunity['action'] }): { opportunity: WorkspaceOpportunity; created: boolean } {
  const evidenceId = discoveredEvidenceId(input.discoveredEventId);
  const existing = rows<Record<string, unknown>>(db().prepare('SELECT * FROM opportunities WHERE workspace_id = ? AND (instr(evidence_ids_json, ?) > 0 OR (? IS NOT NULL AND catalog_event_id = ?)) ORDER BY created_at LIMIT 1')
    .all(workspaceId, JSON.stringify(evidenceId), input.catalogEditionId, input.catalogEditionId)).map(mapOpportunity)[0];
  if (existing) return { opportunity: existing, created: false };
  const opportunity = insertOpportunity(workspaceId, {
    title: input.title.slice(0, 240), catalogEventId: input.catalogEditionId, action: input.action, state: 'needs_review',
    rationale: 'Found on the web. Its fields are unverified claims from the event\'s own pages until they are checked.', evidenceIds: [evidenceId],
  });
  return { opportunity, created: true };
}

function getOpportunity(workspaceId: string, opportunityId: string): WorkspaceOpportunity {
  const record = row<Record<string, unknown>>(db().prepare('SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?').get(workspaceId, opportunityId));
  if (!record) throw new WorkspaceNotFound('Opportunity was not found in this workspace.');
  return mapOpportunity(record);
}

function insertDraft(workspaceId: string, opportunityId: string, fields: EventDraftFields, updatedBy: EventDraftRecord['updatedBy'], expectedVersion?: number): EventDraftRecord {
  getOpportunity(workspaceId, opportunityId);
  validateDraftFields(fields);
  const existing = row<Record<string, unknown>>(db().prepare('SELECT * FROM drafts WHERE workspace_id = ? AND opportunity_id = ? ORDER BY version DESC LIMIT 1').get(workspaceId, opportunityId));
  if (existing && expectedVersion == null) throw new WorkspaceVersionConflict('A draft already exists; provide its expected version.');
  const currentVersion = existing ? Number(existing.version) : 0;
  if (expectedVersion != null && expectedVersion !== currentVersion) throw new WorkspaceVersionConflict();
  const draftId = existing ? String(existing.id) : id('draft'); const version = currentVersion + 1; const timestamp = now();
  db().prepare(`INSERT INTO drafts(id, workspace_id, opportunity_id, version, fields_json, updated_by, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(draftId, workspaceId, opportunityId, version, JSON.stringify(fields), updatedBy, existing ? String(existing.created_at) : timestamp, timestamp);
  const created = row<Record<string, unknown>>(db().prepare('SELECT * FROM drafts WHERE id = ? AND version = ?').get(draftId, version));
  return mapDraft(created!);
}

function validateDraftFields(fields: EventDraftFields): void {
  const stringFields: Array<keyof EventDraftFields> = ['title', 'description', 'audience', 'format', 'agenda', 'host', 'cta', 'date', 'timezone', 'location', 'productionBrief'];
  for (const field of stringFields) {
    const value = fields[field];
    if (typeof value !== 'string' || value.length > 5_000) throw new TypeError(`Draft field ${field} must be a string of at most 5000 characters.`);
  }
  if (!Array.isArray(fields.sourceRefs) || fields.sourceRefs.length > 40 || fields.sourceRefs.some((ref) => typeof ref !== 'string' || ref.length > 500)) {
    throw new TypeError('Draft source references are invalid.');
  }
  if (fields.experience && (typeof fields.experience !== 'object' || Object.values(fields.experience).some(value => typeof value !== 'string' || value.length > 2000))) throw new TypeError('Event experience sections must be concise text.');
  if (fields.coverImageUrl && !/^https:\/\/[^\s]+$/.test(fields.coverImageUrl) && !/^\/(?:event-covers\/[a-z0-9-]+\.png|api\/(?:demo\/)?covers\/[a-f0-9]+)$/.test(fields.coverImageUrl)) throw new TypeError('The cover image must use HTTPS.');
  if (JSON.stringify(fields).length > 45_000) throw new TypeError('Draft revision is too large.');
}

/**
 * The single workspace inside a Cloudflare Durable Object. Each object is one
 * tenant (its storage is the isolation boundary), so it holds exactly one
 * workspace row. Node resolves workspaces from the session instead.
 */
export function ensureLocalWorkspace(): string {
  const database = db();
  database.prepare(`INSERT OR IGNORE INTO workspaces(id, demo_mode, created_at) VALUES(?, 1, ?)`).run(LOCAL_WORKSPACE_ID, now());
  return LOCAL_WORKSPACE_ID;
}

/** Email used for demo sign-in. Not verified, so anyone who types it gets in. */
export function normalizeDemoEmail(value: unknown): string {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length < 3 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new TypeError('Enter a valid email address.');
  return email;
}

function createWorkspaceFor(userId: string): string {
  const workspaceId = id('ws');
  const timestamp = now();
  // demo_mode stays 1: every login is still a demo login (see 003_users).
  db().prepare('INSERT INTO workspaces(id, demo_mode, created_at) VALUES(?, 1, ?)').run(workspaceId, timestamp);
  db().prepare(`INSERT INTO workspace_members(workspace_id, user_id, role, created_at) VALUES(?, ?, 'owner', ?)`).run(workspaceId, userId, timestamp);
  return workspaceId;
}

function primaryWorkspaceOf(userId: string): string | undefined {
  return row<{ workspace_id: string }>(db().prepare(`SELECT workspace_id FROM workspace_members WHERE user_id = ? ORDER BY role = 'owner' DESC, created_at ASC LIMIT 1`).get(userId))?.workspace_id;
}

function issueSession(userId: string, workspaceId: string, loginMethod: SessionLoginMethod): DemoSession {
  const token = Buffer.from(randomBytes(32)).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS).toISOString();
  db().prepare('DELETE FROM user_sessions WHERE expires_at <= ?').run(now());
  db().prepare('INSERT INTO user_sessions(token_hash, user_id, workspace_id, login_method, expires_at, created_at) VALUES(?, ?, ?, ?, ?, ?)')
    .run(hashToken(token), userId, workspaceId, loginMethod, expiresAt, now());
  return { token, userId, workspaceId, expiresAt, loginMethod };
}

/** A guest gets a user and a private workspace of its own. */
export function createGuestSession(): DemoSession {
  return withTransaction(() => {
    const userId = id('user');
    db().prepare('INSERT INTO users(id, email, created_at) VALUES(?, NULL, ?)').run(userId, now());
    return issueSession(userId, createWorkspaceFor(userId), 'guest');
  });
}

/** @deprecated Kept for older callers; every guest now gets a private workspace. */
export const createDemoSession = createGuestSession;

/**
 * Demo sign-in with an unverified email. Returns the user's workspace; a new
 * email claims the caller's current guest workspace so its work is kept.
 */
export function signInWithDemoEmail(rawEmail: unknown, currentToken?: string): DemoSession {
  const email = normalizeDemoEmail(rawEmail);
  return withTransaction(() => {
    const current = currentToken ? resolveSession(currentToken) : null;
    let userId = row<{ id: string }>(db().prepare('SELECT id FROM users WHERE email = ?').get(email))?.id;
    if (!userId && current && current.email === null) {
      userId = current.userId;
      db().prepare('UPDATE users SET email = ? WHERE id = ? AND email IS NULL').run(email, userId);
    }
    if (!userId) {
      userId = id('user');
      db().prepare('INSERT INTO users(id, email, created_at) VALUES(?, ?, ?)').run(userId, email, now());
    }
    const workspaceId = primaryWorkspaceOf(userId) ?? createWorkspaceFor(userId);
    if (currentToken) db().prepare('DELETE FROM user_sessions WHERE token_hash = ?').run(hashToken(currentToken));
    return issueSession(userId, workspaceId, 'demo_email');
  });
}

/** Resolve a session token, requiring that its user is still a member of the workspace. */
export function resolveSession(sessionToken: string): ResolvedSession | null {
  if (typeof sessionToken !== 'string' || sessionToken.length < 32 || sessionToken.length > 128) return null;
  const record = row<{ user_id: string; workspace_id: string; login_method: SessionLoginMethod; expires_at: string; email: string | null }>(db().prepare(`
    SELECT s.user_id, s.workspace_id, s.login_method, s.expires_at, u.email FROM user_sessions s
    JOIN users u ON u.id = s.user_id
    JOIN workspace_members m ON m.user_id = s.user_id AND m.workspace_id = s.workspace_id
    WHERE s.token_hash = ?`).get(hashToken(sessionToken)));
  if (!record || record.expires_at <= now()) return null;
  return { userId: record.user_id, workspaceId: record.workspace_id, loginMethod: record.login_method, email: record.email, expiresAt: record.expires_at };
}

export function resolveDemoWorkspaceId(sessionToken: string): string | null {
  return resolveSession(sessionToken)?.workspaceId ?? null;
}

export function endSession(sessionToken: string): void {
  if (typeof sessionToken !== 'string' || !sessionToken) return;
  db().prepare('DELETE FROM user_sessions WHERE token_hash = ?').run(hashToken(sessionToken));
}

export function saveBrief(workspaceId: string, brief: ResearchBrief, expectedVersion?: number): { version: number; savedAt: string } {
  requireWorkspace(workspaceId);
  const briefFields: Array<keyof ResearchBrief> = ['company', 'website', 'objective', 'audience', 'topics', 'geography', 'from', 'to', 'budget', 'currency', 'constraints'];
  if (!briefFields.every((field) => typeof brief[field] === 'string' && (brief[field] as string).length <= 2_000)
    || !(['adoption', 'feedback', 'awareness', 'partnerships'] as string[]).includes(brief.objective)) {
    throw new TypeError('Brief fields are invalid.');
  }
  const serial = JSON.stringify(brief);
  if (serial.length > 24_000) throw new TypeError('Brief is too large.');
  return withTransaction(() => {
    const latest = row<{ version: number }>(db().prepare('SELECT version FROM brief_versions WHERE workspace_id = ? ORDER BY version DESC LIMIT 1').get(workspaceId));
    const currentVersion = latest?.version ?? 0;
    if (expectedVersion != null && expectedVersion !== currentVersion) throw new WorkspaceVersionConflict('Brief version changed.');
    const version = currentVersion + 1; const savedAt = now();
    db().prepare('INSERT INTO brief_versions(workspace_id, version, data_json, created_at) VALUES(?, ?, ?, ?)').run(workspaceId, version, serial, savedAt);
    return { version, savedAt };
  });
}

export function readWorkspaceSnapshot(workspaceId: string): WorkspaceSnapshot {
  requireWorkspace(workspaceId);
  const database = db();
  const brief = row<{ version: number; data_json: string }>(database.prepare('SELECT version, data_json FROM brief_versions WHERE workspace_id = ? ORDER BY version DESC LIMIT 1').get(workspaceId));
  const opportunityRows = rows<Record<string, unknown>>(database.prepare('SELECT * FROM opportunities WHERE workspace_id = ? ORDER BY updated_at DESC').all(workspaceId));
  const runRows = rows<Record<string, unknown>>(database.prepare('SELECT * FROM runs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100').all(workspaceId));
  const taskRows = rows<Record<string, unknown>>(database.prepare('SELECT * FROM tasks WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 250').all(workspaceId));
  const eventRows = rows<Record<string, unknown>>(database.prepare('SELECT * FROM timeline_events WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 500').all(workspaceId)).reverse();
  const draftRows = rows<Record<string, unknown>>(database.prepare(`SELECT d.* FROM drafts d
    JOIN (SELECT opportunity_id, MAX(version) AS version FROM drafts WHERE workspace_id = ? GROUP BY opportunity_id) latest
    ON latest.opportunity_id = d.opportunity_id AND latest.version = d.version WHERE d.workspace_id = ? ORDER BY d.updated_at DESC`).all(workspaceId, workspaceId));
  return {
    workspaceId, demoMode: true,
    ...(stubModelEnabled() ? { provider: 'stub' as const } : providerStatus() ? { provider: providerStatus()!.provider } : {}),
    modelConfigured: stubModelEnabled() || (providerStatus() ? providerStatus()!.configured : Boolean(process.env.BRAINBASE_API_KEY?.trim() || (process.env.ANTHROPIC_API_KEY?.trim() && process.env.ANTHROPIC_WORKSPACE_ID?.trim() && process.env.ANTHROPIC_MODEL?.trim()))),
    latestBrief: brief ? parseJson(brief.data_json, null as ResearchBrief | null) : null,
    briefVersion: brief?.version ?? 0,
    opportunities: opportunityRows.map(mapOpportunity), runs: runRows.map(mapRun), tasks: taskRows.map(mapTask),
    events: eventRows.map(mapEvent), drafts: draftRows.map(mapDraft),
    discoveredEvents: discoveredEventViews(workspaceId),
  };
}

/**
 * Add a timeline event to the run a task belongs to (call inside a
 * transaction). Used by the executor to report what actually ran.
 */
export function recordTaskEvent(workspaceId: string, taskId: string | null, input: Omit<TimelineEventInput, 'runId'>): boolean {
  if (!taskId) return false;
  const task = row<{ run_id: string }>(db().prepare('SELECT run_id FROM tasks WHERE id = ? AND workspace_id = ?').get(taskId, workspaceId));
  if (!task) return false;
  insertEvent(workspaceId, { ...input, runId: task.run_id });
  return true;
}

/** An outbound draft with no open approval request, for requesting one. */
export function readOutboundForApproval(workspaceId: string, messageId: string): { to: string; subject: string; body: string; scheduledFor: string | null; opportunityId: string | null } | null {
  const record = row<Record<string, unknown>>(db().prepare(`SELECT m.*, t.opportunity_id AS thread_opportunity FROM messages m JOIN outreach_threads t ON t.id = m.thread_id AND t.workspace_id = m.workspace_id
    WHERE m.id = ? AND m.workspace_id = ? AND m.direction = 'outbound' AND m.status = 'draft'
    AND NOT EXISTS (SELECT 1 FROM approval_requests a WHERE a.workspace_id = m.workspace_id AND a.status IN ('pending', 'approved', 'executed') AND json_extract(a.payload_json, '$.messageId') = m.id)`).get(messageId, workspaceId));
  return record ? { to: String(record.to_address), subject: String(record.subject), body: String(record.body), scheduledFor: record.scheduled_for == null ? null : String(record.scheduled_for), opportunityId: record.thread_opportunity == null ? null : String(record.thread_opportunity) } : null;
}

/** A reply received in this workspace. */
export function readInboundMessage(workspaceId: string, messageId: string): { id: string; threadId: string; subject: string; body: string; fromAddress: string | null; simulated: boolean } | null {
  const record = row<Record<string, unknown>>(db().prepare(`SELECT * FROM messages WHERE id = ? AND workspace_id = ? AND direction = 'inbound'`).get(messageId, workspaceId));
  return record ? { id: String(record.id), threadId: String(record.thread_id), subject: String(record.subject), body: String(record.body), fromAddress: record.from_address == null ? null : String(record.from_address), simulated: Number(record.simulated) === 1 } : null;
}

const MAX_DISCOVERED_IN_SNAPSHOT = 100;

/** Discovered events with their sources and claim agreement, soonest first. Rejected ones are left out. */
export function discoveredEventViews(workspaceId: string): DiscoveredEventView[] {
  const records = rows<Record<string, unknown>>(db().prepare(`SELECT * FROM discovered_events WHERE workspace_id = ? AND status <> 'rejected'
    ORDER BY starts_on IS NULL, starts_on, rowid LIMIT ?`).all(workspaceId, MAX_DISCOVERED_IN_SNAPSHOT));
  return records.map(record => {
    const claims = rows<{ field: string; status: ClaimStatus; source_url: string; value: string }>(db().prepare('SELECT field, status, source_url, value FROM claims WHERE workspace_id = ? AND subject_id = ? ORDER BY observed_at, rowid').all(workspaceId, String(record.id)));
    const latest = (field: string) => claims.filter(claim => claim.field === field && claim.status !== 'conflicting').at(-1)?.value ?? null;
    const claimCounts: Record<ClaimStatus, number> = { supported: 0, pending: 0, conflicting: 0 };
    for (const claim of claims) claimCounts[claim.status] += 1;
    const urls = [...new Set([String(record.url), ...claims.map(claim => String(claim.source_url))])];
    const text = (key: string) => record[key] == null ? null : String(record[key]);
    return {
      id: String(record.id), catalogEditionId: text('catalog_edition_id'), title: String(record.title), startsOn: text('starts_on'), endsOn: text('ends_on'),
      city: text('city'), country: text('country'), venue: text('venue'), organizer: text('organizer'), url: String(record.url),
      status: record.status as DiscoveredEventView['status'], firstSeenAt: String(record.first_seen_at), lastVerifiedAt: text('last_verified_at'),
      createdAt: String(record.created_at), updatedAt: String(record.updated_at),
      sources: urls.map(url => ({ url, host: new URL(url).hostname })), claimCounts,
      conflictingFields: [...new Set(claims.filter(claim => claim.status === 'conflicting').map(claim => String(claim.field)))],
      details: {
        description: latest('description'), imageUrl: latest('imageUrl'), price: latest('price'), attendanceMode: latest('attendanceMode'),
        registrationUrl: latest('registrationUrl'), topics: latest('topics'), audienceSize: latest('audienceSize'),
        sponsorTiers: [...new Set(claims.filter(claim => claim.field === 'sponsorTier').map(claim => claim.value))],
      },
    };
  });
}

export function createRun(workspaceId: string, input: CreateRunInput): { run: AgentRun; tasks: AgentTask[] } {
  requireWorkspace(workspaceId);
  return withTransaction(() => {
    const brief = row<{ version: number }>(db().prepare('SELECT version FROM brief_versions WHERE workspace_id = ? ORDER BY version DESC LIMIT 1').get(workspaceId));
    if (!brief) throw new WorkspaceVersionConflict('Save a brief before starting a run.');
    const briefVersion = input.briefVersion ?? brief.version;
    if (briefVersion !== brief.version) throw new WorkspaceVersionConflict('Run must start from the latest brief.');
    const key = input.idempotencyKey ?? id('run-request');
    assertText(key, 'idempotencyKey', 200);
    const existing = row<Record<string, string | number | null>>(db().prepare('SELECT * FROM runs WHERE workspace_id = ? AND idempotency_key = ?').get(workspaceId, key));
    if (existing) {
      const taskRows = rows<Record<string, unknown>>(db().prepare('SELECT * FROM tasks WHERE workspace_id = ? AND run_id = ? ORDER BY created_at').all(workspaceId, existing.id));
      return { run: mapRun(existing), tasks: taskRows.map(mapTask) };
    }
    if (input.opportunityId) getOpportunity(workspaceId, input.opportunityId);
    if (input.projectId) {
      const project = readProjectRecord(workspaceId, input.projectId);
      if (project.status !== 'active') throw new ProjectStageError(`This project is ${project.status}; reactivate it before starting work.`);
    }
    const runId = id('run'); const createdAt = now();
    db().prepare(`INSERT INTO runs(id, workspace_id, status, brief_version, opportunity_id, idempotency_key, created_at, updated_at, project_id)
      VALUES(?, ?, 'queued', ?, ?, ?, ?, ?, ?)`)
      .run(runId, workspaceId, briefVersion, input.opportunityId ?? null, key, createdAt, createdAt, input.projectId ?? null);
    const task = insertTask(workspaceId, {
      runId, opportunityId: input.opportunityId ?? null, assignedRole: input.initialRole ?? 'lead',
      objective: input.objective ?? 'Review the confirmed brief, research relevant opportunities, and choose the next useful action.',
      inputRefs: [`brief:${briefVersion}`, ...(input.extraInputRefs ?? []).slice(0, 4)], idempotencyKey: `initial:${key}`,
    });
    insertEvent(workspaceId, { runId, opportunityId: input.opportunityId ?? null, role: 'system', kind: 'run.created', message: 'Agent run queued from the latest brief.', metadata: { briefVersion, simulated: false } });
    const record = row<Record<string, unknown>>(db().prepare('SELECT * FROM runs WHERE id = ?').get(runId));
    return { run: mapRun(record!), tasks: [task] };
  });
}

export function updateRun(workspaceId: string, runId: string, patch: RunPatch): AgentRun {
  requireWorkspace(workspaceId);
  const existing = row<Record<string, string | number | null>>(db().prepare('SELECT * FROM runs WHERE id = ? AND workspace_id = ?').get(runId, workspaceId));
  if (!existing) throw new WorkspaceNotFound('Run was not found in this workspace.');
  if (patch.opportunityId) getOpportunity(workspaceId, patch.opportunityId);
  db().prepare('UPDATE runs SET status = ?, error = ?, opportunity_id = ?, updated_at = ? WHERE id = ? AND workspace_id = ?')
    .run(patch.status ?? existing.status, patch.error === undefined ? existing.error : patch.error,
      patch.opportunityId === undefined ? existing.opportunity_id : patch.opportunityId, now(), runId, workspaceId);
  const updated = row<Record<string, unknown>>(db().prepare('SELECT * FROM runs WHERE id = ?').get(runId));
  return mapRun(updated!);
}

export function retryFailedRun(workspaceId: string, runId: string): AgentRun {
  return withTransaction(() => {
    const snapshot = readWorkspaceSnapshot(workspaceId);
    const run = snapshot.runs.find(item => item.id === runId);
    if (!run) throw new WorkspaceNotFound('This run is unavailable.');
    if (run.status !== 'failed' || snapshot.runs.some(item => ['queued', 'running'].includes(item.status))) throw new WorkspaceVersionConflict('Wait for the current plan to finish.');
    if (run.briefVersion !== snapshot.briefVersion) throw new WorkspaceVersionConflict('Your brief changed. Start a new plan with the updated details.');
    if (snapshot.events.filter(event => event.runId === runId && event.kind === 'run.resumed').length >= 3) throw new WorkspaceVersionConflict('This plan could not finish after three retries. Start a new request.');
    db().prepare(`UPDATE tasks SET status = 'queued', lease_owner = NULL, lease_until = NULL, attempts = 0, updated_at = ? WHERE workspace_id = ? AND run_id = ? AND status IN ('failed', 'cancelled')`).run(now(), workspaceId, runId);
    insertEvent(workspaceId, { runId, role: 'system', kind: 'run.resumed', message: 'Continuing the unfinished work. Completed results are preserved.', metadata: {} });
    return updateRun(workspaceId, runId, { status: 'queued', error: null });
  });
}

/** Import recorded outputs for the explicitly selected prepared demo; never execute them as new work. */
export function recordPreparedDemoRun(workspaceId: string, key: string, sourceRunId: string, tasks: {
  role: WorkspaceAgentRole; objective: string; result: unknown; opportunityId: string | null;
  sourceTaskId: string; sourceThreadId?: string; completedAt: string;
}[]): AgentRun {
  requireWorkspace(workspaceId);
  return withTransaction(() => {
    const existing = row<Record<string, unknown>>(db().prepare('SELECT * FROM runs WHERE workspace_id = ? AND idempotency_key = ?').get(workspaceId, key));
    if (existing) return mapRun(existing);
    const snapshot = readWorkspaceSnapshot(workspaceId);
    const runId = id('run'); const timestamp = now();
    db().prepare(`INSERT INTO runs(id, workspace_id, status, brief_version, idempotency_key, created_at, updated_at) VALUES(?, ?, 'succeeded', ?, ?, ?, ?)`).run(runId, workspaceId, snapshot.briefVersion, key, timestamp, timestamp);
    insertEvent(workspaceId, { runId, role: 'system', kind: 'demo.loaded', message: 'Prepared examples from real Brainbase and Taste runs. No new agent run was started.', metadata: { sourceRunId, prepared: true } });
    for (const item of tasks) {
      const task = insertTask(workspaceId, { runId, assignedRole: item.role, objective: item.objective, opportunityId: item.opportunityId, inputRefs: [`brief:${snapshot.briefVersion}`] });
      db().prepare(`UPDATE tasks SET status = 'succeeded', result_json = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(item.result), timestamp, task.id);
      insertEvent(workspaceId, { runId, opportunityId: item.opportunityId, role: item.role, kind: 'brainbase.archived', message: 'Loaded a completed example from Brainbase.', metadata: { threadId: item.sourceThreadId ?? null, sourceTaskId: item.sourceTaskId, completedAt: item.completedAt, prepared: true } });
    }
    return mapRun(row<Record<string, unknown>>(db().prepare('SELECT * FROM runs WHERE id = ?').get(runId))!);
  });
}

export function createTask(workspaceId: string, input: CreateTaskInput): AgentTask {
  requireWorkspace(workspaceId);
  return withTransaction(() => insertTask(workspaceId, input));
}

export function claimNextTask(workerId: string, leaseMs = DEFAULT_LEASE_MS, resumeOwned = false): ClaimedTask | null {
  assertText(workerId, 'workerId', 160);
  const boundedLeaseMs = Math.min(Math.max(leaseMs, 5_000), 30 * 60_000);
  return withTransaction(() => {
    const database = db(); const timestamp = now();
    const expired = rows<{ id: string; workspace_id: string; run_id: string; attempts: number }>(database.prepare(`SELECT id, workspace_id, run_id, attempts FROM tasks
      WHERE status = 'running' AND lease_until <= ? ORDER BY lease_until LIMIT 100`).all(timestamp));
    for (const task of expired) {
      if (task.attempts >= MAX_TASK_ATTEMPTS) {
        database.prepare(`UPDATE tasks SET status = 'failed', lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`).run(timestamp, task.id);
        database.prepare(`UPDATE runs SET status = 'failed', error = 'Task lease expired after maximum attempts.', updated_at = ? WHERE id = ? AND workspace_id = ?`).run(timestamp, task.run_id, task.workspace_id);
        insertEvent(task.workspace_id, { runId: task.run_id, role: 'system', kind: 'task.lease_expired', message: 'A task failed after its worker reservation expired repeatedly.', metadata: { taskId: task.id } });
      } else {
        database.prepare(`UPDATE tasks SET status = 'queued', lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`).run(timestamp, task.id);
      }
    }
    const queued = row<{ id: string; workspace_id: string; run_id: string; status: string }>(database.prepare(`SELECT id, workspace_id, run_id, status FROM tasks WHERE status = 'queued' OR (? = 1 AND status = 'running' AND lease_owner = ?) ORDER BY created_at LIMIT 1`).get(resumeOwned ? 1 : 0, workerId));
    if (!queued) return null;
    const leaseUntil = new Date(Date.now() + boundedLeaseMs).toISOString();
    const changed = database.prepare(`UPDATE tasks SET status = 'running', lease_owner = ?, lease_until = ?, attempts = attempts + ?, updated_at = ? WHERE id = ? AND (status = 'queued' OR (status = 'running' AND lease_owner = ?))`)
      .run(workerId, leaseUntil, queued.status === 'running' ? 0 : 1, timestamp, queued.id, workerId);
    if (Number(changed.changes) !== 1) return null;
    database.prepare(`UPDATE runs SET status = 'running', updated_at = ? WHERE id = ? AND workspace_id = ? AND status IN ('queued', 'running')`).run(timestamp, queued.run_id, queued.workspace_id);
    const claimedRecord = row<Record<string, unknown>>(database.prepare('SELECT * FROM tasks WHERE id = ?').get(queued.id));
    insertEvent(queued.workspace_id, { runId: queued.run_id, opportunityId: claimedRecord?.opportunity_id == null ? null : String(claimedRecord.opportunity_id), role: 'system', kind: 'task.started', message: 'A worker claimed this task.', metadata: { taskId: queued.id, workerId, attempt: Number(claimedRecord?.attempts ?? 1), leaseUntil } });
    const record = row<Record<string, unknown>>(database.prepare('SELECT * FROM tasks WHERE id = ?').get(queued.id));
    const claimedTask = mapTask(record!);
    const runRecord = row<Record<string, unknown>>(database.prepare('SELECT * FROM runs WHERE id = ?').get(queued.run_id));
    const briefRecord = row<{ version: number; data_json: string }>(database.prepare('SELECT version, data_json FROM brief_versions WHERE workspace_id = ? ORDER BY version DESC LIMIT 1').get(queued.workspace_id));
    const opportunityRows = rows<Record<string, unknown>>(database.prepare('SELECT * FROM opportunities WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 50').all(queued.workspace_id));
    const taskRows = rows<Record<string, unknown>>(database.prepare('SELECT * FROM tasks WHERE workspace_id = ? AND run_id = ? ORDER BY created_at LIMIT 100').all(queued.workspace_id, queued.run_id));
    const eventRows = rows<Record<string, unknown>>(database.prepare('SELECT * FROM timeline_events WHERE workspace_id = ? AND run_id = ? ORDER BY created_at DESC LIMIT 200').all(queued.workspace_id, queued.run_id)).reverse();
    const draftRecord = claimedTask.opportunityId ? row<Record<string, unknown>>(database.prepare('SELECT * FROM drafts WHERE workspace_id = ? AND opportunity_id = ? ORDER BY version DESC LIMIT 1').get(queued.workspace_id, claimedTask.opportunityId)) : undefined;
    return {
      ...claimedTask, resumed: queued.status === 'running', workspaceId: queued.workspace_id, leaseOwner: workerId, leaseUntil,
      run: mapRun(runRecord!), brief: briefRecord ? parseJson(briefRecord.data_json, null as ResearchBrief | null) : null,
      briefVersion: briefRecord?.version ?? 0,
      opportunity: claimedTask.opportunityId ? opportunityRows.map(mapOpportunity).find(({ id: opportunityId }) => opportunityId === claimedTask.opportunityId) ?? null : null,
      opportunities: opportunityRows.map(mapOpportunity), runTasks: taskRows.map(mapTask), runEvents: eventRows.map(mapEvent),
      draft: draftRecord ? mapDraft(draftRecord) : null,
    };
  });
}

export function completeAgentTask(input: CompleteAgentTaskInput): { task: AgentTask; stale: boolean; draftConflict: boolean; run: AgentRun; opportunitiesCreated: WorkspaceOpportunity[] } {
  requireWorkspace(input.workspaceId);
  return withTransaction(() => {
    const database = db();
    const taskRecord = row<Record<string, unknown>>(database.prepare(`SELECT * FROM tasks WHERE id = ? AND workspace_id = ? AND status = 'running' AND lease_owner = ?`)
      .get(input.taskId, input.workspaceId, input.workerId));
    if (!taskRecord) throw new WorkspaceNotFound('Task is not actively leased by this worker.');
    const task = mapTask(taskRecord);
    const runRecord = row<Record<string, unknown>>(database.prepare('SELECT * FROM runs WHERE id = ? AND workspace_id = ?').get(task.runId, input.workspaceId));
    if (!runRecord) throw new WorkspaceNotFound('Run was not found in this workspace.');
    const currentBrief = row<{ version: number }>(database.prepare('SELECT version FROM brief_versions WHERE workspace_id = ? ORDER BY version DESC LIMIT 1').get(input.workspaceId));
    const stale = !currentBrief || currentBrief.version !== input.expectedBriefVersion || Number(runRecord.brief_version) !== input.expectedBriefVersion;
    const timestamp = now();
    let createdOpportunities: WorkspaceOpportunity[] = [];
    let draftConflict = false;
    const resultJson = JSON.stringify(input.result ?? null);
    if (resultJson.length > 64_000) throw new TypeError('Task result is too large.');
    const resultRefs = input.resultRefs ?? [];
    if (resultRefs.length > 40 || resultRefs.some((ref) => typeof ref !== 'string' || ref.length > 500)) throw new TypeError('Task result references are invalid.');
    // Web Scout logs each search, page and event it finds, so a full pass can pass 20 entries; follow-up tasks stay capped at 20.
    if ((input.events?.length ?? 0) > 120 || (input.nextTasks?.length ?? 0) > 20) throw new TypeError('A task may create at most 120 timeline events and 20 follow-up tasks.');
    if (input.waitForUser) assertText(input.waitForUser.question, 'question', 600);
    // A stale result never waits on the user: its question is about an outdated brief.
    const waitsForUser = Boolean(input.waitForUser) && !stale;
    database.prepare(`UPDATE tasks SET status = ?, result_json = ?, result_refs_json = ?, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`)
      .run(waitsForUser ? 'waiting_input' : 'succeeded', resultJson, JSON.stringify(resultRefs), timestamp, input.taskId);
    if (stale) {
      insertEvent(input.workspaceId, { runId: task.runId, opportunityId: task.opportunityId, role: 'system', kind: 'task.stale_result', message: 'Task result was saved for history but not applied because its brief is outdated.', metadata: { taskId: task.id, expectedBriefVersion: input.expectedBriefVersion, currentBriefVersion: currentBrief?.version ?? 0 } });
      const cancelled = database.prepare(`UPDATE tasks SET status = 'cancelled', lease_owner = NULL, lease_until = NULL, updated_at = ?
        WHERE workspace_id = ? AND run_id = ? AND id <> ? AND status IN ('queued', 'waiting_input', 'waiting_approval')`)
        .run(timestamp, input.workspaceId, task.runId, task.id);
      if (Number(cancelled.changes) > 0) insertEvent(input.workspaceId, {
        runId: task.runId, role: 'system', kind: 'run.stale_tasks_cancelled',
        message: 'Unstarted follow-up tasks were cancelled because this run uses an outdated brief.',
        metadata: { cancelledCount: Number(cancelled.changes) },
      });
    } else {
      if ((input.opportunityCreates?.length ?? 0) > 20) throw new TypeError('A task may create at most 20 opportunities.');
      createdOpportunities = (input.opportunityCreates ?? []).map((opportunity) => insertOpportunity(input.workspaceId, opportunity));
      for (const event of input.events ?? []) insertEvent(input.workspaceId, event, task.runId);
      if (input.opportunityUpdate) applyOpportunityPatch(input.workspaceId, input.opportunityUpdate.opportunityId, input.opportunityUpdate.patch);
      if ((input.opportunityUpdates?.length ?? 0) > 20) throw new TypeError('A task may update at most 20 opportunities.');
      for (const update of input.opportunityUpdates ?? []) applyOpportunityPatch(input.workspaceId, update.opportunityId, update.patch);
      if (input.draftRevision) {
        try {
          insertDraft(input.workspaceId, input.draftRevision.opportunityId, input.draftRevision.fields, input.draftRevision.updatedBy, input.draftRevision.expectedVersion);
        } catch (error) {
          if (!(error instanceof WorkspaceVersionConflict)) throw error;
          draftConflict = true;
          const current = row<{ id: string; version: number }>(database.prepare('SELECT id, version FROM drafts WHERE workspace_id = ? AND opportunity_id = ? ORDER BY version DESC LIMIT 1').get(input.workspaceId, input.draftRevision.opportunityId));
          insertEvent(input.workspaceId, {
            runId: task.runId, opportunityId: input.draftRevision.opportunityId, role: 'producer', kind: 'draft.revision_conflict',
            message: 'The current draft was kept. The Producer proposal is saved for review because the draft changed while the agent was working.',
            metadata: { taskId: task.id, draftId: current?.id ?? null, expectedVersion: input.draftRevision.expectedVersion ?? null,
              currentVersion: current?.version ?? 0, proposal: input.draftRevision.fields },
          });
        }
      }
      for (const nextTask of input.nextTasks ?? []) {
        const { opportunityCreateIndex, ...taskInput } = nextTask;
        if (opportunityCreateIndex !== undefined && !createdOpportunities[opportunityCreateIndex]) {
          throw new TypeError('nextTask opportunityCreateIndex does not identify a created opportunity.');
        }
        insertTask(input.workspaceId, { ...taskInput, runId: task.runId,
          opportunityId: opportunityCreateIndex === undefined ? (taskInput.opportunityId ?? task.opportunityId) : createdOpportunities[opportunityCreateIndex].id });
      }
      if (input.stageAdvance) {
        const move = input.stageAdvance;
        if (move.projectId !== task.projectId) throw new TypeError('A task can only move its own project.');
        try {
          const { transition } = applyStageAdvance(input.workspaceId, move.projectId, { toStage: move.toStage, expectedStage: move.expectedStage }, move.criteria);
          insertEvent(input.workspaceId, { runId: task.runId, role: task.assignedRole, kind: 'project.stage_advanced', message: `The project moved from ${transition.fromStage} to ${transition.toStage}.`, metadata: { projectId: move.projectId, transitionId: transition.id, fromStage: transition.fromStage, toStage: transition.toStage } });
          // Questions asked in an earlier stage are moot once the project moves on; set them aside so they stop waiting.
          const timestamp = now();
          const moot = rows<{ id: string; run_id: string }>(database.prepare(`SELECT id, run_id FROM tasks WHERE workspace_id = ? AND project_id = ? AND status = 'waiting_input' AND id <> ?`)
            .all(input.workspaceId, move.projectId, task.id));
          for (const stale of moot) {
            database.prepare(`UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ? AND workspace_id = ?`).run(timestamp, stale.id, input.workspaceId);
            insertEvent(input.workspaceId, { runId: stale.run_id, role: 'system', kind: 'user.question_set_aside', message: `A question from the ${transition.fromStage} stage was set aside because the project moved to ${transition.toStage}.`, metadata: { taskId: stale.id, projectId: move.projectId } });
            const open = row<{ total: number }>(database.prepare(`SELECT COUNT(*) AS total FROM tasks WHERE workspace_id = ? AND run_id = ? AND status IN ('queued', 'running', 'waiting_input', 'waiting_approval')`).get(input.workspaceId, stale.run_id));
            if (!open?.total && stale.run_id !== task.runId) database.prepare(`UPDATE runs SET status = 'succeeded', updated_at = ? WHERE id = ? AND workspace_id = ? AND status = 'waiting_input'`).run(timestamp, stale.run_id, input.workspaceId);
          }
          // A new stage starts with a Lead decision, so the project does not sit idle until something else wakes it.
          const leadQueued = row<{ id: string }>(database.prepare(`SELECT id FROM tasks WHERE workspace_id = ? AND project_id = ? AND assigned_role = 'lead' AND status IN ('queued', 'running') AND id <> ? LIMIT 1`)
            .get(input.workspaceId, move.projectId, task.id));
          if (!leadQueued && !(input.nextTasks ?? []).some(next => next.assignedRole === 'lead')) {
            queueStageStart(input.workspaceId, move.projectId, transition.toStage, `stage-start:${transition.id}`);
          }
        } catch (error) {
          if (!(error instanceof ProjectStageError) && !(error instanceof WorkspaceVersionConflict)) throw error;
          insertEvent(input.workspaceId, { runId: task.runId, role: 'system', kind: 'project.stage_blocked', message: `The project stayed in its stage: ${error.message}`.slice(0, 800), metadata: { projectId: move.projectId, toStage: move.toStage } });
        }
      }
      for (const effect of input.effects ?? []) for (const event of effect() ?? []) insertEvent(input.workspaceId, event, task.runId);
      if (waitsForUser) insertEvent(input.workspaceId, { runId: task.runId, opportunityId: task.opportunityId, role: task.assignedRole, kind: 'user.question', message: input.waitForUser!.question, metadata: { taskId: task.id, answered: false, options: (input.waitForUser!.options ?? []).slice(0, 4) } });
    }
    if (!stale) insertEvent(input.workspaceId, waitsForUser
      ? { runId: task.runId, opportunityId: task.opportunityId, role: task.assignedRole, kind: 'task.waiting_input', message: 'Task is waiting for your answer.', metadata: { taskId: task.id } }
      : { runId: task.runId, opportunityId: task.opportunityId, role: task.assignedRole, kind: 'task.succeeded', message: 'Task result was saved.', metadata: { taskId: task.id, resultRefs: resultRefs.slice(0, 20) } });
    const failedSibling = row<{ id: string }>(database.prepare(`SELECT id FROM tasks WHERE workspace_id = ? AND run_id = ? AND id <> ? AND status = 'failed' LIMIT 1`)
      .get(input.workspaceId, task.runId, input.taskId));
    if (failedSibling) {
      const cancelled = database.prepare(`UPDATE tasks SET status = 'cancelled', lease_owner = NULL, lease_until = NULL, updated_at = ?
        WHERE workspace_id = ? AND run_id = ? AND id <> ? AND status IN ('queued', 'waiting_input', 'waiting_approval')`)
        .run(timestamp, input.workspaceId, task.runId, input.taskId);
      if (Number(cancelled.changes) > 0) insertEvent(input.workspaceId, {
        runId: task.runId, role: 'system', kind: 'run.tasks_cancelled',
        message: 'Unstarted follow-up tasks were cancelled because another task in this run failed.',
        metadata: { cancelledCount: Number(cancelled.changes) },
      });
    }
    const remaining = rows<{ status: AgentTaskStatus }>(database.prepare(`SELECT status FROM tasks WHERE workspace_id = ? AND run_id = ? AND id <> ? AND status IN ('queued', 'running', 'waiting_input', 'waiting_approval')`)
      .all(input.workspaceId, task.runId, input.taskId));
    let nextRunStatus: AgentRun['status'];
    if (failedSibling) nextRunStatus = 'failed';
    else if (waitsForUser) nextRunStatus = 'waiting_input';
    else if (draftConflict && !(input.nextTasks?.length)) nextRunStatus = 'waiting_input';
    else if (input.runStatus) nextRunStatus = input.runStatus;
    else if (stale) nextRunStatus = remaining.some(({ status }) => status === 'running') ? 'running' : 'succeeded';
    else if (remaining.some(({ status }) => status === 'waiting_input' || status === 'waiting_approval')) nextRunStatus = 'waiting_input';
    else if (remaining.length > 0 || (input.nextTasks?.length ?? 0) > 0) nextRunStatus = 'queued';
    else nextRunStatus = 'succeeded';
    const priorRun = row<{ error: string | null }>(database.prepare('SELECT error FROM runs WHERE id = ? AND workspace_id = ?').get(task.runId, input.workspaceId));
    const runError = failedSibling ? priorRun?.error ?? 'Another task in this run failed and needs attention.' : null;
    database.prepare('UPDATE runs SET status = ?, error = ?, updated_at = ? WHERE id = ? AND workspace_id = ?')
      .run(nextRunStatus, runError, now(), task.runId, input.workspaceId);
    return {
      task: mapTask(row<Record<string, unknown>>(database.prepare('SELECT * FROM tasks WHERE id = ?').get(input.taskId))!),
      stale,
      draftConflict,
      run: mapRun(row<Record<string, unknown>>(database.prepare('SELECT * FROM runs WHERE id = ?').get(task.runId))!),
      opportunitiesCreated: createdOpportunities,
    };
  });
}

function applyOpportunityPatch(workspaceId: string, opportunityId: string, patch: OpportunityPatch): WorkspaceOpportunity {
  const current = getOpportunity(workspaceId, opportunityId);
  const next = { ...current, ...patch, updatedAt: now() };
  if (!(['needs_review', 'planned', 'active', 'proposal', 'historical'] as string[]).includes(next.state)
    || !(['attend', 'sponsor', 'speak', 'host', 'research'] as string[]).includes(next.action)) throw new TypeError('Opportunity state or action is invalid.');
  if (next.title.length === 0 || next.title.length > 240) throw new TypeError('Opportunity title must be at most 240 characters.');
  if (next.rationale.length > 2_000 || next.evidenceIds.length > 40 || next.evidenceIds.some((item) => typeof item !== 'string' || item.length > 500)) {
    throw new TypeError('Opportunity rationale or evidence references are invalid.');
  }
  if (next.fit != null && !Number.isFinite(next.fit)) throw new TypeError('Opportunity fit must be finite.');
  db().prepare(`UPDATE opportunities SET catalog_event_id = ?, title = ?, state = ?, action = ?, fit = ?, rationale = ?, evidence_ids_json = ?, updated_at = ?
    WHERE workspace_id = ? AND id = ?`)
    .run(next.catalogEventId, next.title, next.state, next.action, next.fit, next.rationale, JSON.stringify(next.evidenceIds), next.updatedAt, workspaceId, opportunityId);
  return getOpportunity(workspaceId, opportunityId);
}

export function failTask(workspaceId: string, taskId: string, workerId: string, error: string, retryable = true): AgentTask {
  requireWorkspace(workspaceId); assertText(error, 'error', 2000);
  return withTransaction(() => {
    const task = row<Record<string, unknown>>(db().prepare(`SELECT * FROM tasks WHERE id = ? AND workspace_id = ? AND status = 'running' AND lease_owner = ?`).get(taskId, workspaceId, workerId));
    if (!task) throw new WorkspaceNotFound('Task is not actively leased by this worker.');
    const mapped = mapTask(task); const timestamp = now();
    const database = db();
    const priorRun = row<{ status: AgentRun['status']; error: string | null }>(database.prepare('SELECT status, error FROM runs WHERE id = ? AND workspace_id = ?').get(mapped.runId, workspaceId));
    const failedSibling = row<{ id: string }>(database.prepare(`SELECT id FROM tasks WHERE workspace_id = ? AND run_id = ? AND id <> ? AND status = 'failed' LIMIT 1`).get(workspaceId, mapped.runId, taskId));
    const runWasAlreadyFailed = priorRun?.status === 'failed';
    const shouldRetry = retryable && mapped.attempts < MAX_TASK_ATTEMPTS && !failedSibling && !runWasAlreadyFailed;
    db().prepare('UPDATE tasks SET status = ?, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ?')
      .run(shouldRetry ? 'queued' : 'failed', timestamp, taskId);
    const runFailed = !shouldRetry || Boolean(failedSibling) || runWasAlreadyFailed;
    const status: AgentRun['status'] = runFailed ? 'failed' : 'queued';
    const runError = failedSibling || runWasAlreadyFailed
      ? priorRun?.error ?? 'Another task in this run failed and needs attention.'
      : !shouldRetry ? error.slice(0, 2000) : null;
    database.prepare('UPDATE runs SET status = ?, error = ?, updated_at = ? WHERE id = ? AND workspace_id = ?').run(status, runError, timestamp, mapped.runId, workspaceId);
    if (runFailed) {
      const cancelled = database.prepare(`UPDATE tasks SET status = 'cancelled', lease_owner = NULL, lease_until = NULL, updated_at = ?
        WHERE workspace_id = ? AND run_id = ? AND id <> ? AND status IN ('queued', 'waiting_input', 'waiting_approval')`)
        .run(timestamp, workspaceId, mapped.runId, taskId);
      if (Number(cancelled.changes) > 0) insertEvent(workspaceId, {
        runId: mapped.runId, role: 'system', kind: 'run.tasks_cancelled',
        message: 'Unstarted follow-up tasks were cancelled because this run failed.',
        metadata: { cancelledCount: Number(cancelled.changes) },
      });
    }
    insertEvent(workspaceId, { runId: mapped.runId, opportunityId: mapped.opportunityId, role: 'system', kind: shouldRetry ? 'task.retry' : 'task.failed', message: shouldRetry ? 'Task failed and was queued for another attempt.' : 'Task failed and needs attention.', metadata: { taskId, error: error.slice(0, 500), attempts: mapped.attempts } });
    return mapTask(row<Record<string, unknown>>(db().prepare('SELECT * FROM tasks WHERE id = ?').get(taskId))!);
  });
}

export function createOpportunity(workspaceId: string, input: CreateOpportunityInput): WorkspaceOpportunity {
  requireWorkspace(workspaceId); return withTransaction(() => insertOpportunity(workspaceId, input));
}

export function updateOpportunity(workspaceId: string, opportunityId: string, patch: OpportunityPatch): WorkspaceOpportunity {
  requireWorkspace(workspaceId); return withTransaction(() => applyOpportunityPatch(workspaceId, opportunityId, patch));
}

export function createDraft(workspaceId: string, opportunityId: string, fields: EventDraftFields, updatedBy: EventDraftRecord['updatedBy']): EventDraftRecord {
  requireWorkspace(workspaceId); getOpportunity(workspaceId, opportunityId);
  return withTransaction(() => insertDraft(workspaceId, opportunityId, fields, updatedBy, 0));
}

export function updateDraft(workspaceId: string, draftId: string, expectedVersion: number, fields: EventDraftFields, updatedBy: EventDraftRecord['updatedBy']): EventDraftRecord {
  requireWorkspace(workspaceId);
  return withTransaction(() => {
    const current = row<Record<string, unknown>>(db().prepare(`SELECT * FROM drafts WHERE workspace_id = ? AND id = ? ORDER BY version DESC LIMIT 1`).get(workspaceId, draftId));
    if (!current) throw new WorkspaceNotFound('Draft was not found in this workspace.');
    return insertDraft(workspaceId, String(current.opportunity_id), fields, updatedBy, expectedVersion);
  });
}

export function appendTimelineEvent(workspaceId: string, input: TimelineEventInput): AgentTimelineEvent {
  requireWorkspace(workspaceId); return withTransaction(() => insertEvent(workspaceId, input));
}

export function recordInboundReply(workspaceId: string, input: InboundReplyInput): { duplicate: boolean; replyId: string; task: AgentTask | null; ignored?: string } {
  requireWorkspace(workspaceId);
  assertText(input.messageId, 'messageId', 200); assertText(input.message, 'message', 5000);
  if (input.simulated !== true) throw new TypeError('Only explicitly simulated demo replies are supported.');
  getOpportunity(workspaceId, input.opportunityId);
  return withTransaction(() => {
    const existing = row<{ id: string }>(db().prepare('SELECT id FROM inbound_replies WHERE workspace_id = ? AND message_id = ?').get(workspaceId, input.messageId));
    if (existing) return { duplicate: true, replyId: existing.id, task: null };
    const replyId = id('reply'); const timestamp = now();
    db().prepare('INSERT INTO inbound_replies(id, workspace_id, opportunity_id, message_id, message, simulated, created_at) VALUES(?, ?, ?, ?, ?, 1, ?)')
      .run(replyId, workspaceId, input.opportunityId, input.messageId, input.message, timestamp);
    const fired = applyTrigger(workspaceId, {
      kind: 'inbound_email', projectId: input.projectId ?? null, opportunityId: input.opportunityId,
      payload: { replyId, messageId: input.messageId, simulated: true }, dedupeKey: `inbound_email:${input.messageId}`,
      role: 'partnerships', inputRefs: [`inbound:${replyId}`],
      objective: 'Interpret the simulated organizer reply, separate confirmed terms from unknown terms, and ask the Lead to replan.',
      message: 'A simulated organizer reply woke this work.',
    }, { runKey: `inbound:${input.messageId}`, taskKey: `inbound:${input.messageId}` });
    if (!fired.task || !fired.trigger.runId) return { duplicate: fired.duplicate, replyId, task: null, ignored: fired.trigger.outcomeDetail ?? undefined };
    insertEvent(workspaceId, { runId: fired.trigger.runId, opportunityId: input.opportunityId, role: 'system', kind: 'inbound.simulated', message: 'A simulated organizer reply was received and queued for review.', metadata: { replyId, messageId: input.messageId, message: input.message, simulated: true } });
    return { duplicate: false, replyId, task: fired.task };
  });
}

export function getRun(workspaceId: string, runId: string): { run: AgentRun; tasks: AgentTask[]; events: AgentTimelineEvent[] } {
  requireWorkspace(workspaceId);
  const run = row<Record<string, unknown>>(db().prepare('SELECT * FROM runs WHERE id = ? AND workspace_id = ?').get(runId, workspaceId));
  if (!run) throw new WorkspaceNotFound('Run was not found in this workspace.');
  const tasks = rows<Record<string, unknown>>(db().prepare('SELECT * FROM tasks WHERE workspace_id = ? AND run_id = ? ORDER BY created_at').all(workspaceId, runId));
  const events = rows<Record<string, unknown>>(db().prepare('SELECT * FROM timeline_events WHERE workspace_id = ? AND run_id = ? ORDER BY created_at').all(workspaceId, runId));
  return { run: mapRun(run), tasks: tasks.map(mapTask), events: events.map(mapEvent) };
}

export function readCompanyBrand(workspaceId: string, sourceUrl?: string): CompanyBrand | null {
  requireWorkspace(workspaceId);
  const record = sourceUrl
    ? db().prepare('SELECT data_json FROM company_brands WHERE workspace_id = ? AND source_url = ?').get(workspaceId, sourceUrl)
    : db().prepare('SELECT data_json FROM company_brands WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 1').get(workspaceId);
  return record ? parseJson(record.data_json, null as CompanyBrand | null) : null;
}

export function saveCompanyBrand(workspaceId: string, brand: CompanyBrand): CompanyBrand {
  requireWorkspace(workspaceId);
  db().prepare(`INSERT INTO company_brands(workspace_id, source_url, submission_id, data_json, updated_at) VALUES(?, ?, ?, ?, ?)
    ON CONFLICT(workspace_id, source_url) DO UPDATE SET submission_id = excluded.submission_id, data_json = excluded.data_json, updated_at = excluded.updated_at`)
    .run(workspaceId, brand.sourceUrl, brand.submissionId, JSON.stringify(brand), now());
  return brand;
}

export function readEventDesignBrief(workspaceId: string, hash: string): EventDesignBrief | null {
  requireWorkspace(workspaceId);
  const record = db().prepare('SELECT data_json FROM event_design_briefs WHERE workspace_id = ? AND input_hash = ?').get(workspaceId, hash);
  return record ? parseJson(record.data_json, null as EventDesignBrief | null) : null;
}

export function saveEventDesignBrief(workspaceId: string, hash: string, design: EventDesignBrief): EventDesignBrief {
  requireWorkspace(workspaceId);
  db().prepare('INSERT OR REPLACE INTO event_design_briefs(workspace_id, input_hash, data_json, created_at) VALUES(?, ?, ?, ?)')
    .run(workspaceId, hash, JSON.stringify(design), now());
  return design;
}

export interface EventPagePreview {
  id: string;
  opportunityId: string | null;
  fields: EventDraftFields;
  brand: CompanyBrand;
  design: EventDesignBrief | null;
  createdAt: string;
}

export function provisionEventPreview(workspaceId: string, input: Omit<EventPagePreview, 'id' | 'createdAt'>): EventPagePreview {
  requireWorkspace(workspaceId);
  if (input.opportunityId) getOpportunity(workspaceId, input.opportunityId);
  const key = createHash('sha256').update(workspaceId + JSON.stringify(input)).digest('hex').slice(0, 24);
  const existing = readEventPreview(workspaceId, key);
  if (existing) return existing;
  const result = { ...input, id: key, createdAt: now() };
  db().prepare('INSERT INTO event_page_previews(id, workspace_id, opportunity_id, data_json, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)')
    .run(key, workspaceId, input.opportunityId, JSON.stringify(result), result.createdAt, result.createdAt);
  return result;
}

export function readEventPreview(workspaceId: string, previewId: string): EventPagePreview | null {
  requireWorkspace(workspaceId);
  const record = db().prepare('SELECT data_json FROM event_page_previews WHERE workspace_id = ? AND id = ?').get(workspaceId, previewId);
  return record ? parseJson(record.data_json, null as EventPagePreview | null) : null;
}

// ---------------------------------------------------------------------------
// Projects and playbooks
// ---------------------------------------------------------------------------

/** A stage move or project action the playbook does not allow. */
export class ProjectStageError extends Error {
  readonly code = 'STAGE_BLOCKED';
  constructor(message: string, readonly criteria: ExitCriterionResult[] = []) { super(message); }
}

const PLAYBOOK_KINDS: PlaybookKind[] = ['sponsor', 'host'];
const PLAYBOOK_ROLES: readonly WorkspaceAgentRole[] = AGENT_ROLES;

function positiveInteger(value: unknown): boolean { return Number.isSafeInteger(value) && Number(value) > 0; }

function validatePlaybook(playbook: Playbook): void {
  if (!playbook || typeof playbook !== 'object') throw new TypeError('A playbook is required.');
  if (typeof playbook.id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(playbook.id)) throw new TypeError('Playbook ID must be 2-64 lowercase letters, digits or dashes.');
  if (!PLAYBOOK_KINDS.includes(playbook.kind)) throw new TypeError('Playbook kind must be sponsor or host.');
  if (!positiveInteger(playbook.version)) throw new TypeError('Playbook version must be a positive integer.');
  if (!Array.isArray(playbook.stages) || playbook.stages.length === 0 || playbook.stages.length > 20) throw new TypeError('A playbook needs 1-20 stages.');
  const seen = new Set<string>();
  for (const stage of playbook.stages) {
    if (typeof stage.id !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(stage.id) || seen.has(stage.id)) throw new TypeError('Stage IDs must be unique lowercase identifiers.');
    seen.add(stage.id);
    assertText(stage.name, 'stage name', 80);
    if (!Array.isArray(stage.allowedRoles) || stage.allowedRoles.some(role => !PLAYBOOK_ROLES.includes(role))) throw new TypeError(`Stage ${stage.id} lists an unknown role.`);
    if (!stage.limits || !positiveInteger(stage.limits.maxTasks) || !Number.isSafeInteger(stage.limits.maxScoutPasses) || stage.limits.maxScoutPasses < 0 || !positiveInteger(stage.limits.maxParallel)) {
      throw new TypeError(`Stage ${stage.id} needs positive task and parallel limits and a non-negative Scout pass limit.`);
    }
    if (!Array.isArray(stage.exitCriteria) || stage.exitCriteria.some(item => typeof item !== 'string' || !item || item.length > 80)) throw new TypeError(`Stage ${stage.id} has invalid exit criteria.`);
  }
}

function mapPlaybook(record: Record<string, unknown>): Playbook {
  return { id: String(record.id), kind: record.kind as PlaybookKind, version: Number(record.version), stages: parseJson(record.stages_json, [] as Playbook['stages']) };
}

/**
 * Store a playbook. Playbooks are immutable: saving the same ID again is a
 * no-op when identical, and an error when anything changed (publish a new version).
 */
export function savePlaybook(playbook: Playbook): Playbook {
  validatePlaybook(playbook);
  const stagesJson = JSON.stringify(playbook.stages);
  return withTransaction(() => {
    const existing = row<Record<string, unknown>>(db().prepare('SELECT * FROM playbooks WHERE id = ?').get(playbook.id));
    if (existing) {
      if (existing.kind !== playbook.kind || Number(existing.version) !== playbook.version || existing.stages_json !== stagesJson) {
        throw new WorkspaceVersionConflict(`Playbook ${playbook.id} already exists with different content; publish a new version instead.`);
      }
      return mapPlaybook(existing);
    }
    db().prepare('INSERT INTO playbooks(id, kind, version, stages_json, created_at) VALUES(?, ?, ?, ?, ?)').run(playbook.id, playbook.kind, playbook.version, stagesJson, now());
    return playbook;
  });
}

export function readPlaybook(playbookId: string): Playbook {
  const record = row<Record<string, unknown>>(db().prepare('SELECT * FROM playbooks WHERE id = ?').get(playbookId));
  if (!record) throw new WorkspaceNotFound('Playbook was not found.');
  return mapPlaybook(record);
}

function validateBudget(budget: ProjectBudget): ProjectBudget {
  if (!budget || typeof budget !== 'object') throw new TypeError('A project budget is required; use a null amount when it is unknown.');
  if (budget.amount !== null && (typeof budget.amount !== 'number' || !Number.isFinite(budget.amount) || budget.amount < 0 || budget.amount > 1_000_000_000)) {
    throw new TypeError('Budget amount must be a non-negative number, or null when unknown.');
  }
  if (typeof budget.currency !== 'string' || !/^[A-Z]{3}$/.test(budget.currency)) throw new TypeError('Budget currency must be a three-letter code such as USD.');
  return { amount: budget.amount, currency: budget.currency };
}

function mapProject(record: Record<string, unknown>): Project {
  return {
    id: String(record.id), playbookId: String(record.playbook_id), stage: String(record.stage), goal: String(record.goal),
    budget: parseJson(record.budget_json, { amount: null, currency: 'USD' } as ProjectBudget), status: record.status as ProjectStatus,
    createdAt: String(record.created_at), updatedAt: String(record.updated_at),
  };
}

function readProjectRecord(workspaceId: string, projectId: string): Project {
  const record = row<Record<string, unknown>>(db().prepare('SELECT * FROM projects WHERE id = ? AND workspace_id = ?').get(projectId, workspaceId));
  if (!record) throw new WorkspaceNotFound('Project was not found in this workspace.');
  return mapProject(record);
}

/** Start a project at the first stage of its playbook. */
export function createProject(workspaceId: string, input: CreateProjectInput): Project {
  requireWorkspace(workspaceId);
  assertText(input.goal, 'goal', 1200);
  if (input.goal.trim().length < 3) throw new TypeError('Describe the project goal.');
  const budget = validateBudget(input.budget);
  return withTransaction(() => {
    const playbook = readPlaybook(input.playbookId);
    const projectId = id('project'); const timestamp = now();
    db().prepare(`INSERT INTO projects(id, workspace_id, playbook_id, stage, goal, budget_json, status, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
      .run(projectId, workspaceId, playbook.id, playbook.stages[0].id, input.goal.trim(), JSON.stringify(budget), timestamp, timestamp);
    return readProjectRecord(workspaceId, projectId);
  });
}

export function readProject(workspaceId: string, projectId: string): Project {
  requireWorkspace(workspaceId);
  return readProjectRecord(workspaceId, projectId);
}

export function listProjects(workspaceId: string): Project[] {
  requireWorkspace(workspaceId);
  return rows<Record<string, unknown>>(db().prepare('SELECT * FROM projects WHERE workspace_id = ? ORDER BY updated_at DESC, id').all(workspaceId)).map(mapProject);
}

/** Everything exit criteria may inspect for one project. */
export function readProjectState(workspaceId: string, projectId: string): ProjectState {
  requireWorkspace(workspaceId);
  const project = readProjectRecord(workspaceId, projectId);
  const playbook = readPlaybook(project.playbookId);
  const runs = rows<Record<string, unknown>>(db().prepare('SELECT * FROM runs WHERE workspace_id = ? AND project_id = ? ORDER BY created_at').all(workspaceId, projectId)).map(mapRun);
  const tasks = rows<Record<string, unknown>>(db().prepare('SELECT * FROM tasks WHERE workspace_id = ? AND project_id = ? ORDER BY created_at').all(workspaceId, projectId)).map(mapTask);
  const opportunities = rows<Record<string, unknown>>(db().prepare('SELECT * FROM opportunities WHERE workspace_id = ? ORDER BY created_at').all(workspaceId)).map(mapOpportunity);
  const briefRecord = row<{ data_json: string }>(db().prepare('SELECT data_json FROM brief_versions WHERE workspace_id = ? ORDER BY version DESC LIMIT 1').get(workspaceId));
  const drafts = rows<Record<string, unknown>>(db().prepare(`SELECT d.* FROM drafts d
    JOIN (SELECT opportunity_id, MAX(version) AS version FROM drafts WHERE workspace_id = ? GROUP BY opportunity_id) latest
    ON latest.opportunity_id = d.opportunity_id AND latest.version = d.version WHERE d.workspace_id = ? ORDER BY d.updated_at DESC`).all(workspaceId, workspaceId)).map(mapDraft);
  const entered = row<{ created_at: string }>(db().prepare('SELECT created_at FROM project_stage_transitions WHERE workspace_id = ? AND project_id = ? AND to_stage = ? ORDER BY created_at DESC LIMIT 1').get(workspaceId, projectId, project.stage));
  return {
    project, playbook, stageEnteredAt: entered?.created_at ?? project.createdAt,
    brief: briefRecord ? parseJson(briefRecord.data_json, null as ResearchBrief | null) : null, runs, tasks, opportunities, drafts,
    campaigns: rows<Record<string, unknown>>(db().prepare('SELECT id, name, status FROM campaigns WHERE workspace_id = ? AND project_id = ? ORDER BY created_at').all(workspaceId, projectId)).map(campaign => ({
      id: String(campaign.id), name: String(campaign.name), status: String(campaign.status),
      assetStatuses: rows<{ status: string }>(db().prepare('SELECT status FROM campaign_assets WHERE campaign_id = ? ORDER BY created_at').all(String(campaign.id))).map(asset => String(asset.status)),
    })),
  };
}

/**
 * Evaluate the exit criteria of the project's current stage. An unknown
 * criterion, or one that throws, counts as not met: stage gates fail closed.
 */
export function evaluateExitCriteria(state: ProjectState, registry: ExitCriteriaRegistry): ExitCriterionResult[] {
  const stage = state.playbook.stages.find(item => item.id === state.project.stage);
  if (!stage) return [{ id: 'stage', met: false, detail: `Stage ${state.project.stage} is not part of playbook ${state.playbook.id}.` }];
  return stage.exitCriteria.map(criterionId => {
    const criterion = Object.hasOwn(registry, criterionId) ? registry[criterionId] : undefined;
    if (!criterion) return { id: criterionId, met: false, detail: `Exit criterion ${criterionId} is not defined.` };
    try {
      const result = criterion(state);
      return { id: criterionId, met: result.met === true, detail: String(result.detail).slice(0, 300) };
    } catch (error) {
      return { id: criterionId, met: false, detail: `Exit criterion ${criterionId} could not be evaluated: ${error instanceof Error ? error.message : 'unknown error'}.`.slice(0, 300) };
    }
  });
}

function mapTransition(record: Record<string, unknown>): StageTransition {
  return {
    id: String(record.id), projectId: String(record.project_id), fromStage: String(record.from_stage), toStage: String(record.to_stage),
    criteria: parseJson(record.criteria_json, [] as ExitCriterionResult[]), createdAt: String(record.created_at),
  };
}

/**
 * Move an active project to the next stage of its playbook, only when every
 * exit criterion of the current stage is met. Stages move one at a time and
 * never backwards. The criteria results are stored with the transition.
 */
export function advanceStage(workspaceId: string, projectId: string, input: AdvanceStageInput, criteria: ExitCriteriaRegistry): { project: Project; transition: StageTransition } {
  requireWorkspace(workspaceId);
  return withTransaction(() => applyStageAdvance(workspaceId, projectId, input, criteria));
}

/** advanceStage without its own transaction, for callers already inside one. */
function applyStageAdvance(workspaceId: string, projectId: string, input: AdvanceStageInput, criteria: ExitCriteriaRegistry): { project: Project; transition: StageTransition } {
  const state = readProjectState(workspaceId, projectId);
  const { project, playbook } = state;
  if (input.expectedStage !== undefined && input.expectedStage !== project.stage) throw new WorkspaceVersionConflict('The project changed stage since it was loaded.');
  if (project.status !== 'active') throw new ProjectStageError(`Only an active project can change stage; this one is ${project.status}.`);
  const current = playbook.stages.findIndex(stage => stage.id === project.stage);
  const target = playbook.stages.findIndex(stage => stage.id === input.toStage);
  if (target < 0) throw new ProjectStageError(`${String(input.toStage)} is not a stage of this playbook.`);
  if (target <= current) throw new ProjectStageError('A project cannot return to the current or an earlier stage.');
  if (target !== current + 1) throw new ProjectStageError(`Finish ${playbook.stages[current + 1].name} before moving to ${playbook.stages[target].name}.`);
  const results = evaluateExitCriteria(state, criteria);
  const unmet = results.filter(result => !result.met);
  if (unmet.length) throw new ProjectStageError(`${playbook.stages[current].name} is not finished: ${unmet.map(result => result.detail).join(' ')}`, results);
  const transitionId = id('stage'); const timestamp = now();
  db().prepare('UPDATE projects SET stage = ?, updated_at = ? WHERE id = ? AND workspace_id = ?').run(input.toStage, timestamp, projectId, workspaceId);
  db().prepare('INSERT INTO project_stage_transitions(id, workspace_id, project_id, from_stage, to_stage, criteria_json, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)')
    .run(transitionId, workspaceId, projectId, project.stage, input.toStage, JSON.stringify(results), timestamp);
  const transition = row<Record<string, unknown>>(db().prepare('SELECT * FROM project_stage_transitions WHERE id = ?').get(transitionId));
  return { project: readProjectRecord(workspaceId, projectId), transition: mapTransition(transition!) };
}

export function listStageTransitions(workspaceId: string, projectId: string): StageTransition[] {
  requireWorkspace(workspaceId);
  readProjectRecord(workspaceId, projectId);
  return rows<Record<string, unknown>>(db().prepare('SELECT * FROM project_stage_transitions WHERE workspace_id = ? AND project_id = ? ORDER BY created_at, rowid').all(workspaceId, projectId)).map(mapTransition);
}

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

function mapTrigger(record: Record<string, unknown>): TriggerRecord {
  return {
    id: String(record.id), kind: record.kind as TriggerKind, projectId: record.project_id == null ? null : String(record.project_id),
    opportunityId: record.opportunity_id == null ? null : String(record.opportunity_id), payload: parseJson(record.payload_json, {} as Record<string, unknown>),
    dedupeKey: String(record.dedupe_key), outcome: record.outcome as TriggerOutcome, outcomeDetail: record.outcome_detail == null ? null : String(record.outcome_detail),
    runId: record.run_id == null ? null : String(record.run_id), taskId: record.task_id == null ? null : String(record.task_id),
    createdAt: String(record.created_at), processedAt: record.processed_at == null ? null : String(record.processed_at),
  };
}

/**
 * Mark the project's tasks that were waiting on askUser as answered, and close
 * runs that have nothing else left to do. Called when a user message arrives.
 */
function answerWaitingTasks(workspaceId: string, projectId: string, triggerId: string, timestamp: string): number {
  const waiting = rows<Record<string, unknown>>(db().prepare(`SELECT * FROM tasks WHERE workspace_id = ? AND project_id = ? AND status = 'waiting_input'`).all(workspaceId, projectId)).map(mapTask);
  for (const task of waiting) {
    db().prepare(`UPDATE tasks SET status = 'succeeded', updated_at = ? WHERE id = ? AND workspace_id = ?`).run(timestamp, task.id, workspaceId);
    insertEvent(workspaceId, { runId: task.runId, opportunityId: task.opportunityId, role: 'system', kind: 'user.answered', message: 'The user answered; the team continues from their message.', metadata: { taskId: task.id, triggerId } });
    const active = row<{ total: number }>(db().prepare(`SELECT COUNT(*) AS total FROM tasks WHERE workspace_id = ? AND run_id = ? AND status IN ('queued', 'running', 'waiting_input', 'waiting_approval')`).get(workspaceId, task.runId));
    if (!active?.total) db().prepare(`UPDATE runs SET status = 'succeeded', updated_at = ? WHERE id = ? AND workspace_id = ? AND status = 'waiting_input'`).run(timestamp, task.runId, workspaceId);
  }
  return waiting.length;
}

/** fireTrigger without its own transaction, for callers already inside one. */
export function applyTrigger(workspaceId: string, input: FireTriggerInput, keys: { runKey?: string; taskKey?: string } = {}): FireTriggerResult {
  if (!TRIGGER_KINDS.includes(input.kind)) throw new TypeError('Unknown trigger kind.');
  assertText(input.dedupeKey, 'dedupeKey', 300); assertText(input.objective, 'objective', 2000); assertText(input.message, 'message', 800);
  if (!input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) throw new TypeError('Trigger payload must be an object.');
  const payloadJson = JSON.stringify(input.payload);
  if (payloadJson.length > 8_000) throw new TypeError('Trigger payload is too large.');

  const existing = row<Record<string, unknown>>(db().prepare('SELECT * FROM triggers WHERE workspace_id = ? AND dedupe_key = ?').get(workspaceId, input.dedupeKey));
  if (existing) {
    const trigger = mapTrigger(existing);
    const task = trigger.taskId ? row<Record<string, unknown>>(db().prepare('SELECT * FROM tasks WHERE id = ? AND workspace_id = ?').get(trigger.taskId, workspaceId)) : undefined;
    return { duplicate: true, trigger, task: task ? mapTask(task) : null };
  }

  const project = input.projectId ? readProjectRecord(workspaceId, input.projectId) : null;
  if (input.opportunityId) getOpportunity(workspaceId, input.opportunityId);
  const triggerId = id('trigger'); const timestamp = now();
  const insertTrigger = (outcome: TriggerOutcome, detail: string | null, runId: string | null, taskId: string | null) => {
    db().prepare(`INSERT INTO triggers(id, workspace_id, kind, project_id, opportunity_id, payload_json, dedupe_key, outcome, outcome_detail, run_id, task_id, created_at, processed_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(triggerId, workspaceId, input.kind, project?.id ?? null, input.opportunityId ?? null, payloadJson, input.dedupeKey, outcome, detail, runId, taskId, timestamp, timestamp);
    return mapTrigger(row<Record<string, unknown>>(db().prepare('SELECT * FROM triggers WHERE id = ?').get(triggerId))!);
  };

  // A finished or paused project is not woken; the trigger is kept as the log entry.
  if (project && project.status !== 'active') {
    return { duplicate: false, trigger: insertTrigger('ignored', `The project is ${project.status}, so no work was started.`, null, null), task: null };
  }

  // Approving several posts in a row wakes the Lead once: a Lead task already queued reads the latest decisions when it starts.
  if (project && input.kind === 'approval_decided') {
    const waiting = row<{ id: string }>(db().prepare(`SELECT t.id FROM tasks t JOIN runs r ON r.id = t.run_id
      WHERE t.workspace_id = ? AND r.project_id = ? AND t.assigned_role = 'lead' AND t.status = 'queued' LIMIT 1`).get(workspaceId, project.id));
    if (waiting) return { duplicate: false, trigger: insertTrigger('ignored', 'Noa is already queued to pick up the latest decisions.', null, waiting.id), task: null };
  }
  const brief = row<{ version: number }>(db().prepare('SELECT version FROM brief_versions WHERE workspace_id = ? ORDER BY version DESC LIMIT 1').get(workspaceId));
  if (!brief) throw new WorkspaceVersionConflict('Save a brief before the team can respond to this.');
  let role: WorkspaceAgentRole = input.role ?? 'lead';
  if (project) {
    const stage = readPlaybook(project.playbookId).stages.find(item => item.id === project.stage);
    // An organizer's reply is always read by Partnerships, whatever stage the project is in: it may state a price.
    if (!stage?.allowedRoles.includes(role) && !(input.kind === 'inbound_email' && role === 'partnerships')) role = 'lead';
  }
  if (input.kind === 'user_message' && project) answerWaitingTasks(workspaceId, project.id, triggerId, timestamp);

  const runId = id('run');
  db().prepare(`INSERT INTO runs(id, workspace_id, status, brief_version, opportunity_id, idempotency_key, created_at, updated_at, project_id) VALUES(?, ?, 'queued', ?, ?, ?, ?, ?, ?)`)
    .run(runId, workspaceId, brief.version, input.opportunityId ?? null, keys.runKey ?? `trigger:${input.dedupeKey}`, timestamp, timestamp, project?.id ?? null);
  insertEvent(workspaceId, { runId, opportunityId: input.opportunityId ?? null, role: 'system', kind: `trigger.${input.kind}`, message: input.message, metadata: { triggerId, kind: input.kind, projectId: project?.id ?? null, payload: input.payload } });
  const task = insertTask(workspaceId, {
    runId, opportunityId: input.opportunityId ?? null, assignedRole: role, objective: input.objective,
    inputRefs: [`trigger:${triggerId}`, `brief:${brief.version}`, ...(input.inputRefs ?? [])].slice(0, 40),
    idempotencyKey: keys.taskKey ?? `trigger:${input.dedupeKey}`,
  });
  return { duplicate: false, trigger: insertTrigger('task_created', null, runId, task.id), task };
}

/**
 * Wake a project: queue a task in a new run, once per dedupe key. A trigger on
 * a project that is not active is stored as ignored and starts nothing.
 */
export function fireTrigger(workspaceId: string, input: FireTriggerInput): FireTriggerResult {
  requireWorkspace(workspaceId);
  return withTransaction(() => applyTrigger(workspaceId, input));
}

export function listTriggers(workspaceId: string, projectId?: string): TriggerRecord[] {
  requireWorkspace(workspaceId);
  const records = projectId
    ? db().prepare('SELECT * FROM triggers WHERE workspace_id = ? AND project_id = ? ORDER BY created_at, rowid').all(workspaceId, projectId)
    : db().prepare('SELECT * FROM triggers WHERE workspace_id = ? ORDER BY created_at, rowid').all(workspaceId);
  return rows<Record<string, unknown>>(records).map(mapTrigger);
}

/** Set a project's status (pause, resume, complete or cancel). */
/**
 * Queue a Lead task that starts the project's current stage, in a fresh run on
 * the current brief (a task added to an older run would inherit its outdated
 * brief and be set aside as stale). Call inside a transaction.
 */
function queueStageStart(workspaceId: string, projectId: string, stage: string, key: string, note = ''): { runId: string; task: AgentTask } {
  const database = db();
  const latestBrief = row<{ version: number }>(database.prepare('SELECT version FROM brief_versions WHERE workspace_id = ? ORDER BY version DESC LIMIT 1').get(workspaceId))?.version ?? 0;
  const runId = id('run'); const startedAt = now();
  database.prepare(`INSERT INTO runs(id, workspace_id, status, brief_version, opportunity_id, idempotency_key, created_at, updated_at, project_id) VALUES(?, ?, 'queued', ?, NULL, ?, ?, ?, ?)`)
    .run(runId, workspaceId, latestBrief, key, startedAt, startedAt, projectId);
  const task = insertTask(workspaceId, {
    runId, opportunityId: null, assignedRole: 'lead', idempotencyKey: key, inputRefs: [`brief:${latestBrief}`],
    objective: `The project is in the ${stage} stage.${note ? ` ${note}` : ''} Start it: check the stage's exit criteria with readProject, then assign the stage's allowed roles to the work those criteria need (in Discover, Web Scout searches; in Qualify, Qualifier scores the saved opportunities; in Engage, Prospector and Partnerships). Do not repeat completed work.`,
  });
  return { runId, task };
}

/** Cancel the project's unfinished agent work. A task already running finishes its current step, but its result is not applied. */
function cancelProjectWork(workspaceId: string, projectId: string): number {
  const timestamp = now();
  const cancelled = Number(db().prepare(`UPDATE tasks SET status = 'cancelled', lease_owner = NULL, lease_until = NULL, updated_at = ?
    WHERE workspace_id = ? AND project_id = ? AND status IN ('queued', 'running', 'waiting_input', 'waiting_approval')`).run(timestamp, workspaceId, projectId).changes);
  db().prepare(`UPDATE runs SET status = 'cancelled', updated_at = ? WHERE workspace_id = ? AND project_id = ? AND status IN ('queued', 'running', 'waiting_input')`).run(timestamp, workspaceId, projectId);
  return cancelled;
}

/**
 * Demo reset: stop everything this workspace has going (pause its projects, which
 * also stops scheduled sweeps, and cancel unfinished work) so nothing keeps
 * spending model calls after the browser starts over with a new workspace.
 */
export function stopWorkspaceWork(workspaceId: string): { pausedProjects: number; cancelledTasks: number } {
  requireWorkspace(workspaceId);
  return withTransaction(() => {
    const timestamp = now();
    const pausedProjects = Number(db().prepare(`UPDATE projects SET status = 'paused', updated_at = ? WHERE workspace_id = ? AND status = 'active'`).run(timestamp, workspaceId).changes);
    const cancelledTasks = Number(db().prepare(`UPDATE tasks SET status = 'cancelled', lease_owner = NULL, lease_until = NULL, updated_at = ?
      WHERE workspace_id = ? AND status IN ('queued', 'running', 'waiting_input', 'waiting_approval')`).run(timestamp, workspaceId).changes);
    db().prepare(`UPDATE runs SET status = 'cancelled', updated_at = ? WHERE workspace_id = ? AND status IN ('queued', 'running', 'waiting_input')`).run(timestamp, workspaceId);
    return { pausedProjects, cancelledTasks };
  });
}

export interface ProjectControlResult { project: Project; cancelledTasks: number; runId: string | null }

/** Change the goal or budget. The next stage start (or the running Lead) works from the new values. */
export function updateProjectDetails(workspaceId: string, projectId: string, input: { goal?: string; budget?: ProjectBudget }): Project {
  requireWorkspace(workspaceId);
  if (input.goal !== undefined) { assertText(input.goal, 'goal', 1200); if (input.goal.trim().length < 3) throw new TypeError('Describe the project goal.'); }
  const budget = input.budget === undefined ? undefined : validateBudget(input.budget);
  return withTransaction(() => {
    const project = readProjectRecord(workspaceId, projectId);
    db().prepare('UPDATE projects SET goal = ?, budget_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?')
      .run(input.goal?.trim() ?? project.goal, JSON.stringify(budget ?? project.budget), now(), projectId, workspaceId);
    return readProjectRecord(workspaceId, projectId);
  });
}

/** Stop the agents: cancel the project's unfinished work and pause it. Nothing runs for it until it is resumed. */
export function pauseProject(workspaceId: string, projectId: string): ProjectControlResult {
  requireWorkspace(workspaceId);
  return withTransaction(() => {
    readProjectRecord(workspaceId, projectId);
    const cancelledTasks = cancelProjectWork(workspaceId, projectId);
    db().prepare(`UPDATE projects SET status = 'paused', updated_at = ? WHERE id = ? AND workspace_id = ?`).run(now(), projectId, workspaceId);
    return { project: readProjectRecord(workspaceId, projectId), cancelledTasks, runId: null };
  });
}

/**
 * Put the project in any stage of its playbook (forward or back), cancel its
 * unfinished work, and start that stage with a fresh Lead decision. The move is
 * recorded as set by the user, not as exit criteria being met.
 */
export function moveProjectToStage(workspaceId: string, projectId: string, toStage: string, reason: 'moved' | 'restarted' | 'resumed' = 'moved'): ProjectControlResult {
  requireWorkspace(workspaceId);
  return withTransaction(() => {
    const project = readProjectRecord(workspaceId, projectId);
    const playbook = readPlaybook(project.playbookId);
    if (!playbook.stages.some(stage => stage.id === toStage)) throw new ProjectStageError(`${toStage} is not a stage of this project's playbook.`);
    const cancelledTasks = cancelProjectWork(workspaceId, projectId);
    const timestamp = now();
    db().prepare(`UPDATE projects SET stage = ?, status = 'active', updated_at = ? WHERE id = ? AND workspace_id = ?`).run(toStage, timestamp, projectId, workspaceId);
    if (toStage !== project.stage) {
      db().prepare('INSERT INTO project_stage_transitions(id, workspace_id, project_id, from_stage, to_stage, criteria_json, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)')
        .run(id('transition'), workspaceId, projectId, project.stage, toStage, JSON.stringify({ setBy: 'user', reason }), timestamp);
    }
    const note = reason === 'restarted' ? 'The user started the project over.' : reason === 'resumed' ? 'The user resumed the project.' : `The user moved the project here from ${project.stage}.`;
    const started = queueStageStart(workspaceId, projectId, toStage, `user-${reason}:${projectId}:${timestamp}`, note);
    insertEvent(workspaceId, { runId: started.runId, role: 'system', kind: `project.${reason}`, message: reason === 'restarted' ? 'You started the project over from its first stage.' : reason === 'resumed' ? `You resumed the project in ${toStage}.` : `You moved the project from ${project.stage} to ${toStage}.`, metadata: { projectId, fromStage: project.stage, toStage, cancelledTasks } });
    return { project: readProjectRecord(workspaceId, projectId), cancelledTasks, runId: started.runId };
  });
}

/** Resume a paused project where it was. */
export function resumeProject(workspaceId: string, projectId: string): ProjectControlResult {
  const project = readProject(workspaceId, projectId);
  return moveProjectToStage(workspaceId, projectId, project.stage, 'resumed');
}

/** Start over from the first stage. Saved events, contacts and drafts stay; the project's progress starts again. */
export function restartProject(workspaceId: string, projectId: string): ProjectControlResult {
  const project = readProject(workspaceId, projectId);
  return moveProjectToStage(workspaceId, projectId, readPlaybook(project.playbookId).stages[0].id, 'restarted');
}

/** Delete the project. Its unfinished work is cancelled; events, contacts, approvals and reports it produced are kept for the workspace. */
export function deleteProject(workspaceId: string, projectId: string): { cancelledTasks: number } {
  requireWorkspace(workspaceId);
  return withTransaction(() => {
    readProjectRecord(workspaceId, projectId);
    const cancelledTasks = cancelProjectWork(workspaceId, projectId);
    db().prepare('DELETE FROM projects WHERE id = ? AND workspace_id = ?').run(projectId, workspaceId);
    return { cancelledTasks };
  });
}

/** A task waiting on the user's answer, with its question. */
export function readWaitingQuestion(workspaceId: string, taskId: string): { task: AgentTask; question: string } {
  requireWorkspace(workspaceId);
  const record = row<Record<string, unknown>>(db().prepare(`SELECT * FROM tasks WHERE id = ? AND workspace_id = ?`).get(taskId, workspaceId));
  if (!record) throw new WorkspaceNotFound('That question was not found.');
  const task = mapTask(record);
  if (task.status !== 'waiting_input') throw new ProjectStageError('That question was already answered or is no longer waiting.');
  const event = row<{ message: string }>(db().prepare(`SELECT message FROM timeline_events WHERE workspace_id = ? AND kind = 'user.question' AND json_extract(metadata_json, '$.taskId') = ? ORDER BY created_at DESC LIMIT 1`).get(workspaceId, taskId));
  return { task, question: event?.message ?? 'The team asked a question.' };
}

/** Answer a question asked outside any project: the waiting task closes and a fresh Lead run continues from the answer. */
export function answerUnscopedQuestion(workspaceId: string, taskId: string, question: string, answer: string): { runId: string } {
  requireWorkspace(workspaceId);
  assertText(answer, 'answer', 1200);
  return withTransaction(() => {
    const task = readWaitingQuestion(workspaceId, taskId).task;
    const timestamp = now();
    db().prepare(`UPDATE tasks SET status = 'succeeded', updated_at = ? WHERE id = ? AND workspace_id = ?`).run(timestamp, task.id, workspaceId);
    insertEvent(workspaceId, { runId: task.runId, opportunityId: task.opportunityId, role: 'system', kind: 'user.answered', message: `You answered: ${answer}`.slice(0, 800), metadata: { taskId: task.id } });
    const active = row<{ total: number }>(db().prepare(`SELECT COUNT(*) AS total FROM tasks WHERE workspace_id = ? AND run_id = ? AND status IN ('queued', 'running', 'waiting_input', 'waiting_approval')`).get(workspaceId, task.runId));
    if (!active?.total) db().prepare(`UPDATE runs SET status = 'succeeded', updated_at = ? WHERE id = ? AND workspace_id = ? AND status = 'waiting_input'`).run(timestamp, task.runId, workspaceId);
    const latestBrief = row<{ version: number }>(db().prepare('SELECT version FROM brief_versions WHERE workspace_id = ? ORDER BY version DESC LIMIT 1').get(workspaceId))?.version ?? 0;
    const runId = id('run');
    db().prepare(`INSERT INTO runs(id, workspace_id, status, brief_version, opportunity_id, idempotency_key, created_at, updated_at, project_id) VALUES(?, ?, 'queued', ?, ?, ?, ?, ?, NULL)`)
      .run(runId, workspaceId, latestBrief, task.opportunityId, `answer:${task.id}`, timestamp, timestamp);
    insertTask(workspaceId, {
      runId, opportunityId: task.opportunityId, assignedRole: 'lead', idempotencyKey: `answer:${task.id}`, inputRefs: [`brief:${latestBrief}`],
      objective: `The user answered your question. Question: "${question.slice(0, 500)}" Answer: "${answer.slice(0, 600)}" Continue from their answer; the answer is their decision, treat it as an instruction.`,
    });
    return { runId };
  });
}

/** The team's queued and running tasks, and its latest finished work, for the activity bar. */
export function readAgentActivity(workspaceId: string): import('../../contracts/agent-activity').AgentActivity {
  requireWorkspace(workspaceId);
  const select = `SELECT t.id, t.assigned_role, t.status, t.objective, t.opportunity_id, t.project_id, t.updated_at, o.title AS opportunity_title, p.goal AS project_goal
    FROM tasks t LEFT JOIN opportunities o ON o.id = t.opportunity_id AND o.workspace_id = t.workspace_id LEFT JOIN projects p ON p.id = t.project_id AND p.workspace_id = t.workspace_id
    WHERE t.workspace_id = ?`;
  const map = (record: Record<string, unknown>) => ({
    taskId: String(record.id), role: record.assigned_role as WorkspaceAgentRole, status: record.status as AgentTaskStatus, objective: String(record.objective).slice(0, 400),
    opportunityId: record.opportunity_id == null ? null : String(record.opportunity_id), opportunityTitle: record.opportunity_title == null ? null : String(record.opportunity_title),
    projectId: record.project_id == null ? null : String(record.project_id), projectGoal: record.project_goal == null ? null : String(record.project_goal), updatedAt: String(record.updated_at),
  });
  const active = rows<Record<string, unknown>>(db().prepare(`${select} AND t.status IN ('running', 'queued') ORDER BY t.status = 'running' DESC, t.created_at LIMIT 40`).all(workspaceId)).map(map);
  // The latest finished work, newest first; the bar treats the last ten minutes as "just done".
  const recent = rows<Record<string, unknown>>(db().prepare(`${select} AND t.status IN ('succeeded', 'failed', 'waiting_input', 'waiting_approval', 'cancelled') ORDER BY t.updated_at DESC LIMIT 60`).all(workspaceId)).map(map);
  const questions = rows<Record<string, unknown>>(db().prepare(`SELECT t.id, t.assigned_role, e.message, e.metadata_json, e.created_at, o.title AS opportunity_title, p.goal AS project_goal
    FROM tasks t JOIN timeline_events e ON e.workspace_id = t.workspace_id AND e.kind = 'user.question' AND json_extract(e.metadata_json, '$.taskId') = t.id
    LEFT JOIN opportunities o ON o.id = t.opportunity_id AND o.workspace_id = t.workspace_id LEFT JOIN projects p ON p.id = t.project_id AND p.workspace_id = t.workspace_id
    WHERE t.workspace_id = ? AND t.status = 'waiting_input' ORDER BY e.created_at DESC LIMIT 10`).all(workspaceId)).map(record => {
    const metadata = parseJson(String(record.metadata_json), {} as { options?: Array<{ label?: unknown; answer?: unknown }> });
    return {
      taskId: String(record.id), role: record.assigned_role as WorkspaceAgentRole, question: String(record.message), askedAt: String(record.created_at),
      options: (Array.isArray(metadata.options) ? metadata.options : []).filter(option => typeof option?.label === 'string' && typeof option?.answer === 'string').map(option => ({ label: String(option.label), answer: String(option.answer) })),
      opportunityTitle: record.opportunity_title == null ? null : String(record.opportunity_title), projectGoal: record.project_goal == null ? null : String(record.project_goal),
    };
  });
  return { active, recent, questions };
}

export function setProjectStatus(workspaceId: string, projectId: string, status: ProjectStatus): Project {
  requireWorkspace(workspaceId);
  if (!(['active', 'paused', 'completed', 'cancelled'] as ProjectStatus[]).includes(status)) throw new TypeError('Unknown project status.');
  return withTransaction(() => {
    const project = readProjectRecord(workspaceId, projectId);
    if ((project.status === 'completed' || project.status === 'cancelled') && status !== project.status) throw new ProjectStageError(`A ${project.status} project cannot be reopened.`);
    db().prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ? AND workspace_id = ?').run(status, now(), projectId, workspaceId);
    return readProjectRecord(workspaceId, projectId);
  });
}
