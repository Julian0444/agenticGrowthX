import type { CreateProjectRequest, PlaybookKind, Project, ProjectDetail, ProjectSummary } from '../../contracts/project';
import { latestReport, listPreferences, reportMetrics } from '../analytics/reports';
import { createProject, deleteProject, listProjects, listStageTransitions, moveProjectToStage, pauseProject, readProjectState, restartProject, resumeProject, updateProjectDetails } from '../workspace/repository';
import { PLAYBOOKS, ensurePlaybooks, projectStageProgress } from './playbooks';

// Request handling shared by the Next.js routes and the Cloudflare worker, so
// both hosts expose the same projects API.

function summarize(workspaceId: string, project: Project): ProjectSummary {
  const state = readProjectState(workspaceId, project.id);
  const progress = projectStageProgress(workspaceId, project.id);
  return {
    project,
    kind: state.playbook.kind,
    stages: state.playbook.stages.map(stage => ({ id: stage.id, name: stage.name })),
    stageIndex: state.playbook.stages.findIndex(stage => stage.id === project.stage),
    criteria: progress.criteria,
    hasReport: latestReport(workspaceId, project.id) !== null,
  };
}

/** The latest report with the numbers it was written from, and what the workspace has learned. */
export function readProjectReport(workspaceId: string, projectId: string) {
  readProjectState(workspaceId, projectId);
  return { report: latestReport(workspaceId, projectId), current: reportMetrics(workspaceId, projectId), preferences: listPreferences(workspaceId, { includeUnreviewed: true }) };
}

export function listProjectSummaries(workspaceId: string): ProjectSummary[] {
  ensurePlaybooks();
  return listProjects(workspaceId).map(project => summarize(workspaceId, project));
}

export function readProjectDetail(workspaceId: string, projectId: string): ProjectDetail {
  ensurePlaybooks();
  const state = readProjectState(workspaceId, projectId);
  return { ...summarize(workspaceId, state.project), transitions: listStageTransitions(workspaceId, projectId) };
}

/** Validate an untrusted request body and start the project at Intake. */
export function createProjectFromRequest(workspaceId: string, body: unknown): ProjectSummary {
  const input = (body && typeof body === 'object' ? body : {}) as Partial<CreateProjectRequest>;
  if (input.kind !== 'sponsor' && input.kind !== 'host') throw new TypeError('Choose whether you want to sponsor events or host your own.');
  if (typeof input.goal !== 'string' || input.goal.trim().length < 3 || input.goal.length > 1200) throw new TypeError('Describe the project goal in a sentence.');
  const rawBudget = input.budget as { amount?: unknown; currency?: unknown } | undefined;
  const amount = rawBudget?.amount === null || rawBudget?.amount === undefined || rawBudget?.amount === '' ? null : Number(rawBudget.amount);
  if (amount !== null && (!Number.isFinite(amount) || amount < 0)) throw new TypeError('Enter the budget as a number, or mark it as not decided yet.');
  const currency = typeof rawBudget?.currency === 'string' ? rawBudget.currency.toUpperCase() : 'USD';
  ensurePlaybooks();
  const playbook = PLAYBOOKS[input.kind as PlaybookKind];
  const project = createProject(workspaceId, { playbookId: playbook.id, goal: input.goal.trim(), budget: { amount, currency } });
  return summarize(workspaceId, project);
}

function budgetFromRequest(raw: unknown): { amount: number | null; currency: string } | undefined {
  if (raw === undefined) return undefined;
  const budget = (raw && typeof raw === 'object' ? raw : {}) as { amount?: unknown; currency?: unknown };
  const amount = budget.amount === null || budget.amount === undefined || budget.amount === '' ? null : Number(budget.amount);
  if (amount !== null && (!Number.isFinite(amount) || amount < 0)) throw new TypeError('Enter the budget as a number, or mark it as not decided yet.');
  return { amount, currency: typeof budget.currency === 'string' ? budget.currency.toUpperCase() : 'USD' };
}

/** Edit the goal or budget from an untrusted request body. */
export function updateProjectFromRequest(workspaceId: string, projectId: string, body: unknown): ProjectSummary {
  const input = (body && typeof body === 'object' ? body : {}) as { goal?: unknown; budget?: unknown };
  if (input.goal !== undefined && (typeof input.goal !== 'string' || input.goal.trim().length < 3 || input.goal.length > 1200)) throw new TypeError('Describe the project goal in a sentence.');
  const project = updateProjectDetails(workspaceId, projectId, { goal: input.goal as string | undefined, budget: budgetFromRequest(input.budget) });
  return summarize(workspaceId, project);
}

export type ProjectControlAction = 'pause' | 'resume' | 'restart' | 'move';

/** Stop, resume, start over, or move to a stage, from an untrusted request body. */
export function controlProjectFromRequest(workspaceId: string, projectId: string, body: unknown): { project: ProjectSummary; cancelledTasks: number } {
  ensurePlaybooks();
  const input = (body && typeof body === 'object' ? body : {}) as { action?: unknown; stage?: unknown };
  const result = input.action === 'pause' ? pauseProject(workspaceId, projectId)
    : input.action === 'resume' ? resumeProject(workspaceId, projectId)
    : input.action === 'restart' ? restartProject(workspaceId, projectId)
    : input.action === 'move' && typeof input.stage === 'string' && /^[a-z_]{2,40}$/.test(input.stage) ? moveProjectToStage(workspaceId, projectId, input.stage)
    : null;
  if (!result) throw new TypeError('Choose pause, resume, restart, or move with a stage.');
  return { project: summarize(workspaceId, result.project), cancelledTasks: result.cancelledTasks };
}

export function deleteProjectFromRequest(workspaceId: string, projectId: string): { deleted: true; cancelledTasks: number } {
  return { deleted: true, ...deleteProject(workspaceId, projectId) };
}
