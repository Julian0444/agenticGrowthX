import type { AgentRun, AgentTask, EventDraftRecord, WorkspaceAgentRole, WorkspaceOpportunity } from './agent-workspace';
import type { ApprovalStatus } from './approval';
import type { ResearchBrief } from './event-gtm';

export type PlaybookKind = 'sponsor' | 'host';
export type ProjectStatus = 'active' | 'paused' | 'completed' | 'cancelled';

/** A budget whose amount may be unknown. Unknown stays null; it is never treated as zero. */
export interface ProjectBudget {
  amount: number | null;
  currency: string;
}

export interface StageLimits {
  maxTasks: number;
  maxScoutPasses: number;
  maxParallel: number;
}

/**
 * One playbook stage. Exit criteria are IDs, not code: playbooks are stored as
 * data and the IDs resolve to pure functions in an ExitCriteriaRegistry.
 */
export interface PlaybookStage {
  id: string;
  name: string;
  allowedRoles: WorkspaceAgentRole[];
  limits: StageLimits;
  exitCriteria: string[];
}

/** An immutable, versioned stage template. A new version gets a new ID. */
export interface Playbook {
  id: string;
  kind: PlaybookKind;
  version: number;
  stages: PlaybookStage[];
}

export interface Project {
  id: string;
  playbookId: string;
  stage: string;
  goal: string;
  budget: ProjectBudget;
  status: ProjectStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProjectInput {
  playbookId: string;
  goal: string;
  budget: ProjectBudget;
}

/**
 * What exit criteria can inspect. Opportunities and drafts are workspace-wide
 * for now: they are not yet linked to a project.
 */
export interface ProjectState {
  project: Project;
  playbook: Playbook;
  /** When the project entered its current stage; stage limits count work since then. */
  stageEnteredAt: string;
  /** The workspace's latest brief, or null before one is saved. */
  brief: ResearchBrief | null;
  runs: AgentRun[];
  tasks: AgentTask[];
  opportunities: WorkspaceOpportunity[];
  /** The latest version of each draft. */
  drafts: EventDraftRecord[];
  /** Campaign posts and event pages sent for approval in this project, oldest first. */
  campaignActions: ProjectCampaignAction[];
}

/** One campaign action a person was asked to approve, and whether the executor has run it. */
export interface ProjectCampaignAction {
  approvalId: string;
  kind: 'post_social' | 'publish_event';
  status: ApprovalStatus;
  /** The approved action ran. In course mode the run is simulated and nothing is delivered. */
  executed: boolean;
  simulated: boolean;
}

export interface ExitCriterionResult {
  id: string;
  met: boolean;
  detail: string;
}

/** A pure function over project state. */
export type ExitCriterion = (state: ProjectState) => { met: boolean; detail: string };
export type ExitCriteriaRegistry = Readonly<Record<string, ExitCriterion>>;

export interface StageTransition {
  id: string;
  projectId: string;
  fromStage: string;
  toStage: string;
  criteria: ExitCriterionResult[];
  createdAt: string;
}

export interface AdvanceStageInput {
  toStage: string;
  /** Optimistic check: the stage the caller last saw. */
  expectedStage?: string;
}

/** What the projects UI shows for one project. */
export interface ProjectSummary {
  project: Project;
  kind: PlaybookKind;
  stages: Array<{ id: string; name: string }>;
  stageIndex: number;
  /** Exit criteria of the current stage; empty for the final stage. */
  criteria: ExitCriterionResult[];
  /** A post-event report exists for this project. */
  hasReport?: boolean;
}

export interface ProjectDetail extends ProjectSummary {
  transitions: StageTransition[];
}

/** Body of POST /api/projects. A null budget amount means not decided yet. */
export interface CreateProjectRequest {
  kind: PlaybookKind;
  goal: string;
  budget: ProjectBudget;
}
