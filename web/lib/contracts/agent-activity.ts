import type { AgentTaskStatus, WorkspaceAgentRole } from './agent-workspace';

/** One agent task as the activity bar shows it. */
export interface AgentActivityItem {
  taskId: string;
  role: WorkspaceAgentRole;
  status: AgentTaskStatus;
  objective: string;
  opportunityId: string | null;
  opportunityTitle: string | null;
  projectId: string | null;
  projectGoal: string | null;
  updatedAt: string;
}

/** What the team is doing now, and what it finished in the last few minutes. */
export interface AgentActivity {
  active: AgentActivityItem[];
  recent: AgentActivityItem[];
}

/** The four people on the team and the agent jobs each covers. */
export const TEAM_PERSONAS = [
  { id: 'noa', name: 'Noa', description: 'Event direction', photo: '/agents/noa.png', roles: ['lead', 'analyst'] },
  { id: 'atlas', name: 'Atlas', description: 'Events & places', photo: '/agents/atlas.png', roles: ['web_scout', 'scout', 'qualifier'] },
  { id: 'june', name: 'June', description: 'Partners & outreach', photo: '/agents/june.png', roles: ['prospector', 'partnerships'] },
  { id: 'ari', name: 'Ari', description: 'Event & promotion', photo: '/agents/ari.png', roles: ['producer', 'campaign'] },
] as const satisfies ReadonlyArray<{ id: string; name: string; description: string; photo: string; roles: readonly WorkspaceAgentRole[] }>;

/** A short line for what a job is doing, e.g. "Searching the web". */
export const ROLE_ACTIVITY: Record<WorkspaceAgentRole, { job: string; doing: string }> = {
  lead: { job: 'Lead', doing: 'Planning the next step' },
  scout: { job: 'Scout', doing: 'Searching the event catalog' },
  web_scout: { job: 'Web Scout', doing: 'Searching the web for events' },
  qualifier: { job: 'Qualifier', doing: 'Scoring fit' },
  prospector: { job: 'Prospector', doing: 'Finding contacts' },
  partnerships: { job: 'Partnerships', doing: 'Writing emails' },
  producer: { job: 'Producer', doing: 'Drafting the event' },
  campaign: { job: 'Campaign', doing: 'Planning promotion' },
  analyst: { job: 'Analyst', doing: 'Writing the report' },
};
