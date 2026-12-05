// The course proposal's Workflow and Review agents: patterns, revision briefs and findings.

export type CourseConfiguration = 'single' | 'team' | 'full';
export type OutputStatus = 'in_review' | 'PASSED' | 'needs_human_review' | 'superseded';

export interface PatternExample {
  commentId: string;
  excerpt: string;
  campaignLabel: string | null;
  reviewRound: string;
}

export interface WorkflowPattern {
  id: string;
  projectId: string;
  runId: string;
  taskType: string;
  intent: string;
  automationType: string;
  basis: 'campaign' | 'review_round' | null;
  independentCount: number;
  status: 'proposable' | 'insufficient_evidence';
  reason: string;
  examples: PatternExample[];
  instructionText: string;
  createdAt: string;
}

export interface RevisionBriefContent {
  groups: Array<{ theme: string; commentIds: string[] }>;
  requestedRevisions: Array<{ change: string; priority: 'high' | 'medium' | 'low'; commentIds: string[] }>;
  checklist: Array<{ item: string; commentIds: string[] }>;
  costs: Array<{ item: string; amount: number | null; currency: string | null; sourceRecordId: string | null; status: 'known' | 'unknown' }>;
  /** Filled by code from saved records, never by a model. */
  openConflicts: Array<{ conflictId: string; summary: string; commentIds: string[] }>;
  openDecisions: Array<{ decisionId: string; question: string }>;
  approvedDecisions: Array<{ decisionId: string; question: string; decision: string; decidedBy: string }>;
  resolvedConflicts: Array<{ conflictId: string; summary: string; resolution: string; resolvedBy: string }>;
  emptyReason: string | null;
}

export interface ReviewFinding {
  id: string;
  briefId: string;
  severity: 'blocking' | 'warning';
  foundBy: 'check' | 'review_agent';
  problem: string;
  evidence: string;
  responsible: string;
  createdAt: string;
}

export interface RevisionBrief {
  id: string;
  projectId: string;
  runId: string;
  instructionVersionId: string | null;
  attempt: number;
  content: RevisionBriefContent;
  outputStatus: OutputStatus;
  findings: ReviewFinding[];
  createdAt: string;
}

export interface CourseRun {
  id: string;
  projectId: string;
  kind: 'analyze' | 'consolidate';
  configuration: CourseConfiguration;
  instructionVersionId: string | null;
  status: 'queued' | 'running' | 'done' | 'failed';
  detail: string | null;
  createdAt: string;
  updatedAt: string;
}

export type InstructionStatus = 'proposed' | 'approved' | 'disabled' | 'revoked';
export type InstructionAction = 'propose' | 'approve' | 'edit' | 'disable' | 'restore' | 'revoke' | 'enable' | 'withdraw';

export interface InstructionVersion {
  id: string;
  instructionId: string;
  version: number;
  text: string;
  automationType: 'feedback_consolidation';
  scope: 'project' | 'workspace';
  originProjectId: string;
  status: InstructionStatus;
  enabledProjectIds: string[];
  createdBy: string;
  createdAt: string;
  history: Array<{ action: InstructionAction; projectId: string | null; actor: string; note: string | null; createdAt: string }>;
}
