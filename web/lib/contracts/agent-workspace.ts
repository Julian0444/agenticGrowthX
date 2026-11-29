import type { ResearchBrief } from './event-gtm';

/** Every agent role. scout searches the research catalog; web_scout finds events on the live web; qualifier scores fit. */
export const AGENT_ROLES = ['lead', 'scout', 'web_scout', 'qualifier', 'prospector', 'partnerships', 'producer', 'campaign', 'analyst'] as const;
export type WorkspaceAgentRole = typeof AGENT_ROLES[number];

export type OpportunityState = 'needs_review' | 'planned' | 'active' | 'proposal' | 'historical';
export type AgentRunStatus = 'queued' | 'running' | 'waiting_input' | 'succeeded' | 'failed';
export type AgentTaskStatus = 'queued' | 'running' | 'waiting_input' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled';

export interface WorkspaceOpportunity {
  event?: import('./event-gtm').EventDetail | null;
  id: string;
  catalogEventId: string | null;
  title: string;
  state: OpportunityState;
  action: 'attend' | 'sponsor' | 'speak' | 'host' | 'research';
  fit: number | null;
  rationale: string;
  evidenceIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AgentRun {
  id: string;
  status: AgentRunStatus;
  briefVersion: number;
  opportunityId: string | null;
  /** Null for runs created before projects existed. */
  projectId?: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentTask {
  id: string;
  runId: string;
  opportunityId: string | null;
  /** Inherited from the run; null for older tasks. */
  projectId?: string | null;
  assignedRole: WorkspaceAgentRole;
  objective: string;
  status: AgentTaskStatus;
  inputRefs: string[];
  resultRefs: string[];
  result: unknown;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

export interface AgentTimelineEvent {
  id: string;
  runId: string;
  opportunityId: string | null;
  role: WorkspaceAgentRole | 'system';
  kind: string;
  message: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface EventDraftFields {
  experience?: { venue: string; guests: string; atmosphere: string; artDirection: string; foodAndDrink: string; budgetGuidance: string };
  coverImageUrl?: string;
  coverSource?: 'generated' | 'brand';
  coverPrompt?: string;
  title: string;
  description: string;
  audience: string;
  format: string;
  agenda: string;
  host: string;
  cta: string;
  date: string;
  timezone: string;
  location: string;
  productionBrief: string;
  sourceRefs: string[];
  proposedDetails?: { date: string; time: string; venue: string; capacity: string };
}

export interface EventDraftRecord {
  id: string;
  opportunityId: string;
  version: number;
  fields: EventDraftFields;
  updatedAt: string;
  updatedBy: 'user' | WorkspaceAgentRole;
}

export interface WorkspaceSnapshot {
  /** 'stub' is the deterministic test provider: it does no research. */
  provider?: 'brainbase' | 'anthropic' | 'openrouter' | 'claude-agent-sdk' | 'auto' | 'stub';
  workspaceId: string;
  demoMode: true;
  modelConfigured: boolean;
  latestBrief: ResearchBrief | null;
  briefVersion: number;
  opportunities: WorkspaceOpportunity[];
  runs: AgentRun[];
  tasks: AgentTask[];
  events: AgentTimelineEvent[];
  drafts: EventDraftRecord[];
  /** Events Web Scout found on the live web; fields are claims with sources, not verified facts. */
  discoveredEvents?: import('./discovery').DiscoveredEventView[];
}

export interface StartAgentRunInput {
  opportunityId?: string;
}

export interface StartAgentRunResult {
  run: AgentRun;
  tasks: AgentTask[];
}

export interface InboundReplyInput {
  opportunityId: string;
  /** Wakes this project when set; older replies have none. */
  projectId?: string | null;
  messageId: string;
  message: string;
  simulated: true;
}

export interface SaveDraftInput {
  expectedVersion: number;
  fields: EventDraftFields;
}
