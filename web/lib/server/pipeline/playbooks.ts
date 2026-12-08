import type { WorkspaceOpportunity } from '../../contracts/agent-workspace';
import type {
  AdvanceStageInput, ExitCriteriaRegistry, ExitCriterion, ExitCriterionResult, Playbook, PlaybookKind, PlaybookStage, Project, ProjectState, StageLimits, StageTransition,
} from '../../contracts/project';
import { advanceStage, evaluateExitCriteria, readProjectState, savePlaybook } from '../workspace/repository';

// The sponsor and host playbooks from docs/multi-agent-pipeline.md §3.2.
//
// Version 1 uses only the roles that exist today (Lead, Scout, Partnerships,
// Producer). When Web Scout, Qualifier, Prospector, Campaign and Analyst land,
// publish version 2 with those roles: playbooks are immutable once saved.

/** Thresholds the exit criteria use. Tune them by publishing a new playbook version. */
export const CRITERIA_THRESHOLDS = {
  /** Scout saves at most three candidates per run. */
  minCandidates: 3,
  minFit: 60,
  minShortlist: 1,
} as const;

const DECIDED_ACTIONS: ReadonlyArray<WorkspaceOpportunity['action']> = ['attend', 'sponsor', 'speak'];
const DECIDED_STATES: ReadonlyArray<WorkspaceOpportunity['state']> = ['planned', 'active'];

const filled = (value: string | undefined) => typeof value === 'string' && value.trim().length > 0;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Evidence beyond the brief itself: catalog records, research or source URLs. */
function hasSourceEvidence(opportunity: WorkspaceOpportunity): boolean {
  return opportunity.evidenceIds.some(evidenceId => !evidenceId.startsWith('brief:'));
}

function succeededTasks(state: ProjectState, role: string) {
  return state.tasks.filter(task => task.assignedRole === role && task.status === 'succeeded');
}

function toolCallList(result: unknown, key: 'outreachDrafts' | 'replySummaries'): unknown[] {
  const toolCalls = result && typeof result === 'object' ? (result as { toolCalls?: Record<string, unknown> }).toolCalls : undefined;
  const value = toolCalls?.[key];
  return Array.isArray(value) ? value : [];
}

/** Keeps the criterion IDs as typed keys while giving every entry the ExitCriterion signature. */
const defineCriteria = <T extends Record<string, ExitCriterion>>(criteria: T): { readonly [K in keyof T]: ExitCriterion } => criteria;

/** Pure functions over project state. Every playbook criterion ID must be defined here. */
export const EXIT_CRITERIA = defineCriteria({
  brief_ready: state => {
    const brief = state.brief;
    const missing = brief ? (['audience', 'geography', 'from', 'to'] as const).filter(field => !filled(brief[field])) : [];
    if (!brief) return { met: false, detail: 'Save a brief with the audience, regions and date window.' };
    return missing.length
      ? { met: false, detail: `The brief is missing: ${missing.join(', ')}.` }
      : { met: true, detail: 'The brief names the audience, regions and date window.' };
  },

  host_constraints_ready: state => {
    const preferences = state.brief?.preferences ?? {};
    return filled(preferences.formats) || filled(preferences.guestCount)
      ? { met: true, detail: 'The brief sets the event format or size.' }
      : { met: false, detail: 'Add the event format or expected guest count to the brief.' };
  },

  candidates_found: state => {
    const found = state.opportunities.filter(item => item.action !== 'host' && item.state !== 'historical' && hasSourceEvidence(item)).length;
    return found >= CRITERIA_THRESHOLDS.minCandidates
      ? { met: true, detail: `${plural(found, 'candidate event')} with source evidence.` }
      : { met: false, detail: `${plural(found, 'candidate event')} with source evidence; ${CRITERIA_THRESHOLDS.minCandidates} needed.` };
  },

  shortlist_ready: state => {
    const shortlisted = state.opportunities.filter(item => DECIDED_ACTIONS.includes(item.action) && DECIDED_STATES.includes(item.state)
      && item.fit !== null && item.fit >= CRITERIA_THRESHOLDS.minFit).length;
    return shortlisted >= CRITERIA_THRESHOLDS.minShortlist
      ? { met: true, detail: `${plural(shortlisted, 'opportunity')} planned with fit ${CRITERIA_THRESHOLDS.minFit} or higher.` }
      : { met: false, detail: `Plan at least ${CRITERIA_THRESHOLDS.minShortlist} opportunity to attend, sponsor or speak at, with fit ${CRITERIA_THRESHOLDS.minFit} or higher.` };
  },

  host_concept_proposed: state => state.opportunities.some(item => item.action === 'host')
    ? { met: true, detail: 'An owned event concept is proposed.' }
    : { met: false, detail: 'Propose an owned event concept.' },

  host_concept_planned: state => state.opportunities.some(item => item.action === 'host' && DECIDED_STATES.includes(item.state))
    ? { met: true, detail: 'An owned event concept is planned.' }
    : { met: false, detail: 'Decide which owned event concept to plan.' },

  outreach_prepared: state => {
    const prepared = succeededTasks(state, 'partnerships')
      // A private draft without a recipient is not outreach yet: it needs a saved contact and an approval request.
      .some(task => toolCallList(task.result, 'outreachDrafts').some(draft => typeof draft === 'object' && draft !== null && typeof (draft as { to?: unknown }).to === 'string') || toolCallList(task.result, 'replySummaries').length > 0);
    // Drafted, not sent: nothing leaves the app until approvals and the executor exist.
    return prepared
      ? { met: true, detail: 'Outreach is drafted or a reply is interpreted for this project.' }
      : { met: false, detail: 'Draft outreach to a saved organizer contact (it waits for your approval) or interpret an organizer reply.' };
  },

  concept_drafted: state => {
    const draftedFor = new Set(state.drafts.map(draft => draft.opportunityId));
    const drafted = succeededTasks(state, 'producer').some(task => task.opportunityId !== null && draftedFor.has(task.opportunityId));
    return drafted
      ? { met: true, detail: 'Producer drafted a concept for this project.' }
      : { met: false, detail: 'Have Producer draft the activation or event concept for this project.' };
  },

  // Launched means a person signed off on the promotion: every asset is decided and at least one approved.
  // In course mode an approved post is copy ready to publish; nothing is posted for the user.
  campaign_launched: state => {
    const campaigns = (state.campaigns ?? []).filter(item => item.status !== 'cancelled' && item.assetStatuses.length > 0);
    if (!campaigns.length) return { met: false, detail: 'Have Campaign Launcher plan the promotion and draft its posts for your approval.' };
    const statuses = campaigns.flatMap(item => item.assetStatuses);
    const waiting = statuses.filter(status => status === 'draft' || status === 'pending_approval').length;
    const approved = statuses.filter(status => status === 'approved' || status === 'done').length;
    if (waiting) return { met: false, detail: `${plural(waiting, 'promotion post')} still ${waiting === 1 ? 'waits' : 'wait'} for your approval.` };
    if (!approved) return { met: false, detail: 'No promotion post was approved. Ask Campaign Launcher for a new draft.' };
    return { met: true, detail: `The promotion is approved: ${plural(approved, 'post')} ready to publish.` };
  },
});

export type ExitCriterionId = keyof typeof EXIT_CRITERIA;
export const PLAYBOOK_EXIT_CRITERIA: ExitCriteriaRegistry = EXIT_CRITERIA;

const limits = (maxTasks: number, maxScoutPasses: number, maxParallel: number): StageLimits => ({ maxTasks, maxScoutPasses, maxParallel });
const stage = (id: string, name: string, allowedRoles: PlaybookStage['allowedRoles'], stageLimits: StageLimits, exitCriteria: ExitCriterionId[]): PlaybookStage => ({
  id, name, allowedRoles, limits: stageLimits, exitCriteria,
});

export const SPONSOR_PLAYBOOK: Playbook = {
  id: 'sponsor-v1', kind: 'sponsor', version: 1,
  stages: [
    stage('intake', 'Intake', ['lead'], limits(3, 0, 1), ['brief_ready']),
    stage('discover', 'Discover', ['lead', 'scout'], limits(12, 2, 3), ['candidates_found']),
    stage('qualify', 'Qualify', ['lead', 'scout'], limits(8, 1, 3), ['shortlist_ready']),
    stage('engage', 'Engage', ['lead', 'partnerships'], limits(12, 0, 3), ['outreach_prepared']),
    stage('build', 'Build', ['lead', 'producer'], limits(6, 0, 2), ['concept_drafted']),
    stage('promote', 'Promote', ['lead', 'producer'], limits(6, 0, 2), ['campaign_launched']),
    stage('learn', 'Learn', ['lead'], limits(3, 0, 1), []),
  ],
};

export const HOST_PLAYBOOK: Playbook = {
  id: 'host-v1', kind: 'host', version: 1,
  stages: [
    stage('intake', 'Intake', ['lead'], limits(3, 0, 1), ['brief_ready', 'host_constraints_ready']),
    stage('discover', 'Discover', ['lead', 'scout'], limits(12, 2, 3), ['host_concept_proposed']),
    stage('qualify', 'Qualify', ['lead', 'scout'], limits(8, 1, 3), ['host_concept_planned']),
    stage('engage', 'Engage', ['lead', 'partnerships'], limits(12, 0, 3), ['outreach_prepared']),
    stage('build', 'Build', ['lead', 'producer'], limits(6, 0, 2), ['concept_drafted']),
    stage('promote', 'Promote', ['lead', 'producer'], limits(6, 0, 2), ['campaign_launched']),
    stage('learn', 'Learn', ['lead'], limits(3, 0, 1), []),
  ],
};

/**
 * Version 2 adds Web Scout (live-web discovery) to Discover and Qualify.
 * Everything else matches version 1; projects already on v1 keep v1.
 */
function withWebScout(playbook: Playbook, id: string): Playbook {
  return {
    ...playbook, id, version: 2,
    stages: playbook.stages.map(item => item.id === 'discover' || item.id === 'qualify' ? { ...item, allowedRoles: [...item.allowedRoles, 'web_scout'] } : item),
  };
}

export const SPONSOR_PLAYBOOK_V2 = withWebScout(SPONSOR_PLAYBOOK, 'sponsor-v2');
export const HOST_PLAYBOOK_V2 = withWebScout(HOST_PLAYBOOK, 'host-v2');

/** Version 3 adds Qualifier (computed fit and reasons) to Qualify. */
function withQualifier(playbook: Playbook, id: string): Playbook {
  return {
    ...playbook, id, version: 3,
    stages: playbook.stages.map(item => item.id === 'qualify' ? { ...item, allowedRoles: [...item.allowedRoles, 'qualifier'] } : item),
  };
}

export const SPONSOR_PLAYBOOK_V3 = withQualifier(SPONSOR_PLAYBOOK_V2, 'sponsor-v3');
export const HOST_PLAYBOOK_V3 = withQualifier(HOST_PLAYBOOK_V2, 'host-v3');

/** Version 4 adds Prospector (sourced contacts, role inboxes first) to Engage. */
function withProspector(playbook: Playbook, id: string): Playbook {
  return {
    ...playbook, id, version: 4,
    stages: playbook.stages.map(item => item.id === 'engage' ? { ...item, allowedRoles: [...item.allowedRoles, 'prospector'] } : item),
  };
}

export const SPONSOR_PLAYBOOK_V4 = withProspector(SPONSOR_PLAYBOOK_V3, 'sponsor-v4');
export const HOST_PLAYBOOK_V4 = withProspector(HOST_PLAYBOOK_V3, 'host-v4');

/** Version 5 adds Campaign Launcher (a dated, approval-gated campaign) to Promote. */
function withCampaign(playbook: Playbook, id: string): Playbook {
  return {
    ...playbook, id, version: 5,
    stages: playbook.stages.map(item => item.id === 'promote' ? { ...item, allowedRoles: [...item.allowedRoles, 'campaign'] } : item),
  };
}

export const SPONSOR_PLAYBOOK_V5 = withCampaign(SPONSOR_PLAYBOOK_V4, 'sponsor-v5');
export const HOST_PLAYBOOK_V5 = withCampaign(HOST_PLAYBOOK_V4, 'host-v5');

/** Version 6 adds Analyst (post-event report and learned preferences) to Learn. */
function withAnalyst(playbook: Playbook, id: string): Playbook {
  return {
    ...playbook, id, version: 6,
    stages: playbook.stages.map(item => item.id === 'learn' ? { ...item, allowedRoles: [...item.allowedRoles, 'analyst'] } : item),
  };
}

export const SPONSOR_PLAYBOOK_V6 = withAnalyst(SPONSOR_PLAYBOOK_V5, 'sponsor-v6');
export const HOST_PLAYBOOK_V6 = withAnalyst(HOST_PLAYBOOK_V5, 'host-v6');

/** The playbook each new project starts with. */
export const PLAYBOOKS: Readonly<Record<PlaybookKind, Playbook>> = { sponsor: SPONSOR_PLAYBOOK_V6, host: HOST_PLAYBOOK_V6 };

/** Store every published playbook version. Safe to call on every start: identical playbooks are a no-op. */
export function ensurePlaybooks(): Playbook[] {
  return [SPONSOR_PLAYBOOK, HOST_PLAYBOOK, SPONSOR_PLAYBOOK_V2, HOST_PLAYBOOK_V2, SPONSOR_PLAYBOOK_V3, HOST_PLAYBOOK_V3, SPONSOR_PLAYBOOK_V4, HOST_PLAYBOOK_V4, SPONSOR_PLAYBOOK_V5, HOST_PLAYBOOK_V5, SPONSOR_PLAYBOOK_V6, HOST_PLAYBOOK_V6].map(savePlaybook);
}

/** Exit-criteria progress for the project's current stage, for the UI and the Lead. */
export function projectStageProgress(workspaceId: string, projectId: string): { project: Project; stage: PlaybookStage | undefined; criteria: ExitCriterionResult[] } {
  const state = readProjectState(workspaceId, projectId);
  return {
    project: state.project,
    stage: state.playbook.stages.find(item => item.id === state.project.stage),
    criteria: evaluateExitCriteria(state, PLAYBOOK_EXIT_CRITERIA),
  };
}

/** Advance a project using the playbook exit criteria. */
export function advanceProjectStage(workspaceId: string, projectId: string, input: AdvanceStageInput): { project: Project; transition: StageTransition } {
  return advanceStage(workspaceId, projectId, input, PLAYBOOK_EXIT_CRITERIA);
}
