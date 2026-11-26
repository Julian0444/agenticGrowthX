import { database as db, transaction as withTransaction } from '@growthx/storage';
import { WorkspaceNotFound } from '../workspace/repository';

// Per-project budgets for search, fetch and render calls. A call is counted
// before the network request and is not refunded if the request fails: the
// provider may still bill or rate-limit it. Work outside a project has no
// project budget; the per-task caps still apply.

export type ToolKind = 'search' | 'fetch' | 'render';

export const DEFAULT_TOOL_BUDGETS: Readonly<Record<ToolKind, number>> = { search: 100, fetch: 300, render: 30 };

export interface ToolUsage { tool: ToolKind; used: number; limit: number; remaining: number }

export class ToolBudgetExhausted extends Error {
  readonly code = 'BUDGET_EXHAUSTED';
  constructor(readonly usage: ToolUsage) {
    super(`This project has used its ${usage.limit} ${usage.tool} call${usage.limit === 1 ? '' : 's'}. Raise the budget or work with what has been found.`);
  }
}

const TOOLS: ToolKind[] = ['search', 'fetch', 'render'];

function now(): string { return new Date().toISOString(); }

function requireProject(workspaceId: string, projectId: string): void {
  if (!db().prepare('SELECT 1 FROM projects WHERE id = ? AND workspace_id = ?').get(projectId, workspaceId)) throw new WorkspaceNotFound('Project was not found in this workspace.');
}

function ensureRow(workspaceId: string, projectId: string, tool: ToolKind): void {
  db().prepare('INSERT OR IGNORE INTO project_tool_usage(workspace_id, project_id, tool, used, limit_value, updated_at) VALUES(?, ?, ?, 0, ?, ?)')
    .run(workspaceId, projectId, tool, DEFAULT_TOOL_BUDGETS[tool], now());
}

function readRow(projectId: string, tool: ToolKind): ToolUsage {
  const record = db().prepare('SELECT used, limit_value FROM project_tool_usage WHERE project_id = ? AND tool = ?').get(projectId, tool) as { used: number; limit_value: number };
  const used = Number(record.used); const limit = Number(record.limit_value);
  return { tool, used, limit, remaining: Math.max(0, limit - used) };
}

function assertTool(tool: ToolKind): void {
  if (!TOOLS.includes(tool)) throw new TypeError('Unknown tool budget.');
}

/** Count `amount` calls, or refuse without counting when they would exceed the budget. */
export function consumeToolBudget(workspaceId: string, projectId: string, tool: ToolKind, amount = 1): ToolUsage {
  assertTool(tool);
  if (!Number.isSafeInteger(amount) || amount < 1) throw new TypeError('Budget amounts are positive integers.');
  return withTransaction(() => {
    requireProject(workspaceId, projectId);
    ensureRow(workspaceId, projectId, tool);
    const updated = db().prepare('UPDATE project_tool_usage SET used = used + ?, updated_at = ? WHERE project_id = ? AND tool = ? AND used + ? <= limit_value')
      .run(amount, now(), projectId, tool, amount);
    if (!Number(updated.changes)) throw new ToolBudgetExhausted(readRow(projectId, tool));
    return readRow(projectId, tool);
  });
}

export function readToolUsage(workspaceId: string, projectId: string): ToolUsage[] {
  return withTransaction(() => {
    requireProject(workspaceId, projectId);
    return TOOLS.map(tool => { ensureRow(workspaceId, projectId, tool); return readRow(projectId, tool); });
  });
}

/** Change a project's cap for one tool. Usage so far is kept. */
export function setToolBudget(workspaceId: string, projectId: string, tool: ToolKind, limit: number): ToolUsage {
  assertTool(tool);
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 100_000) throw new TypeError('A tool budget is a whole number from 0 to 100000.');
  return withTransaction(() => {
    requireProject(workspaceId, projectId);
    ensureRow(workspaceId, projectId, tool);
    db().prepare('UPDATE project_tool_usage SET limit_value = ?, updated_at = ? WHERE project_id = ? AND tool = ?').run(limit, now(), projectId, tool);
    return readRow(projectId, tool);
  });
}

/** Charge the project when there is one; work outside a project is not budgeted here. */
export function chargeProject(budget: { workspaceId: string; projectId: string | null } | undefined, tool: ToolKind): ToolUsage | null {
  if (!budget?.projectId) return null;
  return consumeToolBudget(budget.workspaceId, budget.projectId, tool);
}
