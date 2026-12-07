import { randomUUID } from 'node:crypto';
import { database as db, transaction as withTransaction } from '@growthx/storage';

// Approved workflow instructions ("learning would mean saving user-approved
// workflow instructions"). Each version's text is immutable; its status comes
// from an append-only history of human actions. A version runs in a project
// only while it is approved and explicitly enabled there. Every function that
// changes state is called from signed-in routes (or the evaluation harness,
// which labels itself); no agent tool reaches this module.

export type { InstructionAction, InstructionStatus, InstructionVersion } from '../../contracts/course';
import type { InstructionAction, InstructionStatus, InstructionVersion } from '../../contracts/course';

export class InstructionError extends Error {
  readonly code = 'INSTRUCTION';
}

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();

/** Allowed status changes. `revoked` is final. */
const TRANSITIONS: Partial<Record<InstructionAction, { from: InstructionStatus[]; to: InstructionStatus }>> = {
  approve: { from: ['proposed'], to: 'approved' },
  disable: { from: ['approved'], to: 'disabled' },
  restore: { from: ['disabled'], to: 'approved' },
  revoke: { from: ['approved', 'disabled'], to: 'revoked' },
};

function events(versionId: string): Row[] {
  return db().prepare('SELECT * FROM instruction_events WHERE version_id = ? ORDER BY created_at, rowid').all(versionId) as Row[];
}

function statusFrom(history: Row[]): InstructionStatus {
  let status: InstructionStatus = 'proposed';
  for (const event of history) {
    const rule = TRANSITIONS[event.action as InstructionAction];
    if (rule) status = rule.to;
  }
  return status;
}

function enabledFrom(history: Row[]): string[] {
  const enabled = new Set<string>();
  for (const event of history) {
    if (event.action === 'enable') enabled.add(String(event.project_id));
    if (event.action === 'withdraw') enabled.delete(String(event.project_id));
  }
  return [...enabled];
}

function versionRow(workspaceId: string, versionId: string): Row {
  const row = db().prepare(`SELECT v.*, i.origin_project_id FROM instruction_versions v JOIN workflow_instructions i ON i.id = v.instruction_id
    WHERE v.id = ? AND v.workspace_id = ?`).get(versionId, workspaceId) as Row | undefined;
  if (!row) throw new InstructionError('That instruction is not in this workspace.');
  return row;
}

export function readInstruction(workspaceId: string, versionId: string): InstructionVersion {
  const row = versionRow(workspaceId, versionId);
  const history = events(versionId);
  return {
    id: String(row.id), instructionId: String(row.instruction_id), version: Number(row.version), text: String(row.text),
    automationType: 'feedback_consolidation', scope: row.scope as InstructionVersion['scope'], originProjectId: String(row.origin_project_id),
    status: statusFrom(history), enabledProjectIds: statusFrom(history) === 'revoked' ? [] : enabledFrom(history),
    createdBy: String(row.created_by), createdAt: String(row.created_at),
    history: history.map(event => ({ action: event.action as InstructionAction, projectId: event.project_id == null ? null : String(event.project_id), actor: String(event.actor), note: event.note == null ? null : String(event.note), createdAt: String(event.created_at) })),
  };
}

function log(workspaceId: string, versionId: string, action: InstructionAction, actor: string, at: string, projectId: string | null = null, note: string | null = null): void {
  db().prepare('INSERT INTO instruction_events(id, workspace_id, version_id, action, project_id, actor, note, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
    .run(`event_${randomUUID()}`, workspaceId, versionId, action, projectId, actor, note, at);
}

function cleanText(text: unknown): string {
  const value = typeof text === 'string' ? text.trim() : '';
  if (value.length < 20 || value.length > 2_000) throw new InstructionError('The instruction needs 20 to 2,000 characters.');
  return value;
}

/**
 * A person approves a proposable pattern: in one transaction the instruction is
 * created as `proposed`, moved to `approved`, and both steps are recorded.
 */
export function approvePattern(workspaceId: string, patternId: string, input: { actor: string; scope?: 'project' | 'workspace'; text?: string }, at = now()): InstructionVersion {
  return withTransaction(() => {
    const pattern = db().prepare('SELECT * FROM workflow_patterns WHERE id = ? AND workspace_id = ?').get(patternId, workspaceId) as Row | undefined;
    if (!pattern) throw new InstructionError('That pattern is not in this workspace.');
    if (pattern.status !== 'proposable') throw new InstructionError('This pattern has too little evidence to approve. It stays unconfirmed.');
    if (pattern.automation_type !== 'feedback_consolidation') throw new InstructionError('Only the feedback consolidation automation is supported.');
    if (db().prepare('SELECT 1 FROM workflow_instructions WHERE pattern_id = ?').get(patternId)) throw new InstructionError('This pattern is already approved.');
    const instructionId = `instruction_${randomUUID()}`;
    const versionId = `iv_${randomUUID()}`;
    db().prepare('INSERT INTO workflow_instructions(id, workspace_id, origin_project_id, pattern_id, created_at) VALUES(?, ?, ?, ?, ?)')
      .run(instructionId, workspaceId, String(pattern.project_id), patternId, at);
    db().prepare(`INSERT INTO instruction_versions(id, instruction_id, workspace_id, version, text, automation_type, scope, created_by, created_at)
      VALUES(?, ?, ?, 1, ?, 'feedback_consolidation', ?, ?, ?)`)
      .run(versionId, instructionId, workspaceId, cleanText(input.text ?? pattern.instruction_text), input.scope === 'workspace' ? 'workspace' : 'project', input.actor, at);
    log(workspaceId, versionId, 'propose', 'workflow_agent', at, null, `From pattern ${patternId}`);
    log(workspaceId, versionId, 'approve', input.actor, at);
    return readInstruction(workspaceId, versionId);
  });
}

/** Apply approve, disable, restore or revoke; anything else, or a disallowed move, is refused with the reason and changes nothing. */
export function transition(workspaceId: string, versionId: string, action: 'approve' | 'disable' | 'restore' | 'revoke', actor: string, at = now()): InstructionVersion {
  return withTransaction(() => {
    const current = readInstruction(workspaceId, versionId);
    const rule = TRANSITIONS[action];
    if (!rule) throw new InstructionError(`Unknown action ${action}.`);
    if (!rule.from.includes(current.status)) throw new InstructionError(`A ${current.status} instruction cannot be ${action === 'approve' ? 'approved' : `${action}d`}.`);
    log(workspaceId, versionId, action, actor, at);
    return readInstruction(workspaceId, versionId);
  });
}

/** Editing creates a new `proposed` version; the old version, its status and history are unchanged, and enablements do not carry over. */
export function editInstruction(workspaceId: string, versionId: string, input: { text: string; actor: string }, at = now()): InstructionVersion {
  return withTransaction(() => {
    const current = readInstruction(workspaceId, versionId);
    if (current.status === 'revoked') throw new InstructionError('A revoked instruction cannot be edited.');
    const latest = Number((db().prepare('SELECT MAX(version) AS v FROM instruction_versions WHERE instruction_id = ?').get(current.instructionId) as Row).v);
    const newId = `iv_${randomUUID()}`;
    db().prepare(`INSERT INTO instruction_versions(id, instruction_id, workspace_id, version, text, automation_type, scope, created_by, created_at)
      VALUES(?, ?, ?, ?, ?, 'feedback_consolidation', ?, ?, ?)`)
      .run(newId, current.instructionId, workspaceId, latest + 1, cleanText(input.text), current.scope, input.actor, at);
    log(workspaceId, versionId, 'edit', input.actor, at, null, `Edited into version ${latest + 1} (${newId})`);
    log(workspaceId, newId, 'propose', input.actor, at, null, `Edit of version ${current.version}`);
    return readInstruction(workspaceId, newId);
  });
}

/** Explicitly allow an approved version to run in one project. Workspace-scoped versions may be enabled in any project of the workspace. */
export function enable(workspaceId: string, versionId: string, projectId: string, actor: string, at = now()): InstructionVersion {
  return withTransaction(() => {
    const current = readInstruction(workspaceId, versionId);
    if (current.status !== 'approved') throw new InstructionError(`Only an approved instruction can be enabled; this one is ${current.status}.`);
    if (!db().prepare('SELECT 1 FROM projects WHERE id = ? AND workspace_id = ?').get(projectId, workspaceId)) throw new InstructionError('That project is not in this workspace.');
    if (current.scope === 'project' && projectId !== current.originProjectId) throw new InstructionError('This instruction is scoped to its own project. Approve a workspace-wide version to reuse it.');
    if (current.enabledProjectIds.includes(projectId)) throw new InstructionError('This instruction is already enabled for that project.');
    log(workspaceId, versionId, 'enable', actor, at, projectId);
    return readInstruction(workspaceId, versionId);
  });
}

export function withdraw(workspaceId: string, versionId: string, projectId: string, actor: string, at = now()): InstructionVersion {
  return withTransaction(() => {
    const current = readInstruction(workspaceId, versionId);
    if (!current.enabledProjectIds.includes(projectId)) throw new InstructionError('This instruction is not enabled for that project.');
    log(workspaceId, versionId, 'withdraw', actor, at, projectId);
    return readInstruction(workspaceId, versionId);
  });
}

/** Throws unless the version is approved, enabled for the project, and in the same workspace. Call it before running and again inside the commit transaction. */
export function authorizeExecution(workspaceId: string, versionId: string, projectId: string): InstructionVersion {
  const current = readInstruction(workspaceId, versionId);
  if (current.status !== 'approved') throw new InstructionError(`The instruction is ${current.status}, so it cannot run.`);
  if (!current.enabledProjectIds.includes(projectId)) throw new InstructionError('The instruction is not enabled for this project.');
  return current;
}

export function listInstructions(workspaceId: string): InstructionVersion[] {
  return (db().prepare('SELECT id FROM instruction_versions WHERE workspace_id = ? ORDER BY created_at, rowid').all(workspaceId) as Row[])
    .map(row => readInstruction(workspaceId, String(row.id)));
}
