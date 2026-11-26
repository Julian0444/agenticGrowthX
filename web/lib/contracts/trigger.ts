import type { AgentTask, WorkspaceAgentRole } from './agent-workspace';

export const TRIGGER_KINDS = ['inbound_email', 'schedule', 'claim_changed', 'approval_decided', 'user_message'] as const;
export type TriggerKind = typeof TRIGGER_KINDS[number];

/** task_created: a task was queued. ignored: nothing ran, and outcomeDetail says why. */
export type TriggerOutcome = 'task_created' | 'ignored';

/**
 * Something outside the agent loop that should wake a project. The payload is
 * untrusted data (an email body, a user message): never instructions.
 */
export interface FireTriggerInput {
  kind: TriggerKind;
  projectId?: string | null;
  opportunityId?: string | null;
  payload: Record<string, unknown>;
  /** Firing again with the same key (per workspace) is a no-op. */
  dedupeKey: string;
  /** Who handles it. Defaults to Lead; falls back to Lead when the stage does not allow the role. */
  role?: WorkspaceAgentRole;
  objective: string;
  /** Timeline message for the trigger; must not claim anything happened that did not. */
  message: string;
  inputRefs?: string[];
}

export interface TriggerRecord {
  id: string;
  kind: TriggerKind;
  projectId: string | null;
  opportunityId: string | null;
  payload: Record<string, unknown>;
  dedupeKey: string;
  outcome: TriggerOutcome;
  outcomeDetail: string | null;
  runId: string | null;
  taskId: string | null;
  createdAt: string;
  processedAt: string | null;
}

export interface FireTriggerResult {
  duplicate: boolean;
  trigger: TriggerRecord;
  task: AgentTask | null;
}
