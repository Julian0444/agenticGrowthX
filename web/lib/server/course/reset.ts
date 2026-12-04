import { randomUUID } from 'node:crypto';
import { database as db, transaction as withTransaction } from '@growthx/storage';
import { listInstructions, withdraw } from './instructions';

// A person starts the feedback → revision brief flow over for one project.
// Everything in the flow is archived, not deleted: it disappears from the
// dialog and from what the agents read, and stays in the database with who
// reset it and when. An instruction turned on here is turned off (not
// revoked), so the person approves the repeated step again from fresh
// evidence. A run in progress blocks the reset, so no result lands afterwards.

export class ResetError extends Error {}

/** Tables archived by a reset, in the order they are counted. */
export const RESET_TABLES = ['feedback_comments', 'source_records', 'conflict_records', 'open_decisions', 'workflow_patterns', 'revision_briefs', 'course_runs'] as const;

/** SQL that keeps archived rows out of a query over one of RESET_TABLES. */
export const NOT_ARCHIVED = 'id NOT IN (SELECT item_id FROM archived_items)';

export interface ResetResult {
  resetId: string;
  counts: Record<typeof RESET_TABLES[number], number>;
  instructionsTurnedOff: number;
}

export function resetMaterials(workspaceId: string, projectId: string, actor: string, at = new Date().toISOString()): ResetResult {
  return withTransaction(() => {
    const project = db().prepare('SELECT 1 FROM projects WHERE id = ? AND workspace_id = ?').get(projectId, workspaceId);
    if (!project) throw new ResetError('That project is not in this workspace.');
    const active = db().prepare(`SELECT 1 FROM course_runs WHERE workspace_id = ? AND project_id = ? AND status IN ('queued', 'running') AND ${NOT_ARCHIVED}`).get(workspaceId, projectId);
    if (active) throw new ResetError('An agent is still working on this project. Wait for it to finish, then start over.');

    const resetId = `reset_${randomUUID()}`;
    const counts = {} as ResetResult['counts'];
    const ids: Array<[string, string]> = [];
    for (const table of RESET_TABLES) {
      const rows = db().prepare(`SELECT id FROM ${table} WHERE workspace_id = ? AND project_id = ? AND ${NOT_ARCHIVED}`).all(workspaceId, projectId) as Array<{ id: string }>;
      counts[table] = rows.length;
      for (const row of rows) ids.push([String(row.id), table]);
    }
    db().prepare('INSERT INTO materials_resets(id, workspace_id, project_id, reset_by, counts_json, created_at) VALUES(?, ?, ?, ?, ?, ?)').run(resetId, workspaceId, projectId, actor, JSON.stringify(counts), at);
    const archive = db().prepare('INSERT INTO archived_items(item_id, item_table, reset_id) VALUES(?, ?, ?)');
    for (const [id, table] of ids) archive.run(id, table, resetId);

    let instructionsTurnedOff = 0;
    for (const instruction of listInstructions(workspaceId)) {
      if (!instruction.enabledProjectIds.includes(projectId)) continue;
      withdraw(workspaceId, instruction.id, projectId, actor, at);
      instructionsTurnedOff += 1;
    }
    return { resetId, counts, instructionsTurnedOff };
  });
}
