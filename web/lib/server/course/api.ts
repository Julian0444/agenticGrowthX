import { courseModeEnabled } from '../course-mode';
import { personOf } from '../materials/api';
import type { ResolvedSession } from '../workspace/repository';
import { readBoundedJson } from '../workspace/session';
import { approvePattern, editInstruction, enable, InstructionError, listInstructions, transition, withdraw } from './instructions';
import { CourseRunError, enqueueRun, listBriefs, listPatterns, listRuns } from './orchestrator';

// Request handling for the workflow routes. Approving, enabling, editing and
// the other instruction actions are made by the signed-in person; agents have
// no route or tool for them.

export { CourseRunError, InstructionError };

async function body(request: Request): Promise<Record<string, unknown>> {
  const value = await readBoundedJson(request, 10_000);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('A JSON object is required.');
  return value as Record<string, unknown>;
}

export function workflowState(session: ResolvedSession, projectId: string) {
  const instructions = listInstructions(session.workspaceId).map(item => ({ ...item, enabledHere: item.enabledProjectIds.includes(projectId) }));
  return {
    patterns: listPatterns(session.workspaceId, projectId),
    instructions: instructions.filter(item => item.originProjectId === projectId || item.scope === 'workspace'),
    briefs: listBriefs(session.workspaceId, projectId),
    runs: listRuns(session.workspaceId, projectId),
    courseMode: courseModeEnabled(),
  };
}

export async function startRunFromRequest(session: ResolvedSession, request: Request, projectId: string) {
  const input = await body(request);
  const kind = input.kind === 'analyze' ? 'analyze' : 'consolidate';
  return { run: enqueueRun(session.workspaceId, projectId, { kind, configuration: 'full', instructionVersionId: typeof input.instructionVersionId === 'string' ? input.instructionVersionId : null }) };
}

export async function approvePatternFromRequest(session: ResolvedSession, request: Request, patternId: string) {
  const input = await body(request);
  return { instruction: approvePattern(session.workspaceId, patternId, { actor: personOf(session), scope: input.scope === 'workspace' ? 'workspace' : 'project', text: typeof input.text === 'string' && input.text.trim() ? input.text : undefined }) };
}

const ACTIONS = ['approve', 'disable', 'restore', 'revoke', 'edit', 'enable', 'withdraw'] as const;

export async function instructionActionFromRequest(session: ResolvedSession, request: Request, versionId: string, action: string) {
  if (!ACTIONS.includes(action as typeof ACTIONS[number])) throw new InstructionError(`Unknown action ${action}.`);
  const input = await body(request);
  const actor = personOf(session);
  const projectId = typeof input.projectId === 'string' ? input.projectId : '';
  if (action === 'edit') return { instruction: editInstruction(session.workspaceId, versionId, { text: String(input.text ?? ''), actor }) };
  if (action === 'enable') return { instruction: enable(session.workspaceId, versionId, projectId, actor) };
  if (action === 'withdraw') return { instruction: withdraw(session.workspaceId, versionId, projectId, actor) };
  return { instruction: transition(session.workspaceId, versionId, action as 'approve' | 'disable' | 'restore' | 'revoke', actor) };
}
