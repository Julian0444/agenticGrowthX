import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase } from '@growthx/storage';
import type { AgentTask, EventDraftRecord, WorkspaceOpportunity } from '../lib/contracts/agent-workspace';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import type { ProjectCampaignAction, ProjectState } from '../lib/contracts/project';
import {
  CRITERIA_THRESHOLDS, EXIT_CRITERIA, HOST_PLAYBOOK, PLAYBOOKS, SPONSOR_PLAYBOOK,
  advanceProjectStage, ensurePlaybooks, projectStageProgress,
} from '../lib/server/pipeline/playbooks';
import { ProjectStageError, createGuestSession, createProject, readPlaybook, saveBrief } from '../lib/server/workspace/repository';

const timestamp = '2026-09-28T12:00:00.000Z';

const brief: ResearchBrief = {
  company: 'Acme', website: 'https://acme.example', objective: 'partnerships', audience: 'Platform engineering leads',
  topics: 'AI infrastructure', geography: 'San Francisco', from: '2027-01-01', to: '2027-03-31',
  budget: '15000', currency: 'USD', constraints: '',
};

let sequence = 0;
function opportunity(overrides: Partial<WorkspaceOpportunity> = {}): WorkspaceOpportunity {
  sequence += 1;
  return {
    id: `opp_${sequence}`, catalogEventId: null, title: `Event ${sequence}`, state: 'needs_review', action: 'research', fit: null,
    rationale: 'Under review.', evidenceIds: [`evt-catalog-${sequence}`], createdAt: timestamp, updatedAt: timestamp, ...overrides,
  };
}

function task(overrides: Partial<AgentTask> = {}): AgentTask {
  sequence += 1;
  return {
    id: `task_${sequence}`, runId: 'run_1', opportunityId: null, projectId: 'project_1', assignedRole: 'lead', objective: 'Work.',
    status: 'succeeded', inputRefs: [], resultRefs: [], result: null, attempts: 1, createdAt: timestamp, updatedAt: timestamp, ...overrides,
  };
}

function draft(opportunityId: string): EventDraftRecord {
  return {
    id: `draft_${opportunityId}`, opportunityId, version: 1, updatedAt: timestamp, updatedBy: 'producer',
    fields: { title: 'Concept', description: 'A concept.', audience: '', format: '', agenda: '', host: '', cta: '', date: '', timezone: '', location: '', productionBrief: '', sourceRefs: [] },
  };
}

/** A pure project state; criteria never touch the database. */
function state(overrides: Partial<ProjectState> = {}): ProjectState {
  return {
    project: { id: 'project_1', playbookId: SPONSOR_PLAYBOOK.id, stage: 'intake', goal: 'Sponsor events', budget: { amount: 15000, currency: 'USD' }, status: 'active', createdAt: timestamp, updatedAt: timestamp },
    playbook: SPONSOR_PLAYBOOK, stageEnteredAt: timestamp, brief, runs: [], tasks: [], opportunities: [], drafts: [], campaignActions: [], ...overrides,
  };
}

const met = (id: keyof typeof EXIT_CRITERIA, value: ProjectState) => EXIT_CRITERIA[id](value).met;

// --- Stage order and shape ("snapshots") -----------------------------------

const STAGE_ORDER = ['intake', 'discover', 'qualify', 'engage', 'build', 'promote', 'learn'];

test('both playbooks follow the design-doc stage order', () => {
  assert.deepEqual(SPONSOR_PLAYBOOK.stages.map(item => item.id), STAGE_ORDER);
  assert.deepEqual(HOST_PLAYBOOK.stages.map(item => item.id), STAGE_ORDER);
  assert.deepEqual(Object.keys(PLAYBOOKS), ['sponsor', 'host']);
});

test('sponsor playbook snapshot', () => {
  assert.deepEqual(SPONSOR_PLAYBOOK.stages.map(item => [item.id, item.allowedRoles.join('+'), `${item.limits.maxTasks}/${item.limits.maxScoutPasses}/${item.limits.maxParallel}`, item.exitCriteria.join('+')]), [
    ['intake', 'lead', '3/0/1', 'brief_ready'],
    ['discover', 'lead+scout', '12/2/3', 'candidates_found'],
    ['qualify', 'lead+scout', '8/1/3', 'shortlist_ready'],
    ['engage', 'lead+partnerships', '12/0/3', 'outreach_prepared'],
    ['build', 'lead+producer', '6/0/2', 'concept_drafted'],
    ['promote', 'lead+producer', '6/0/2', 'campaign_launched'],
    ['learn', 'lead', '3/0/1', ''],
  ]);
});

test('host playbook snapshot', () => {
  assert.deepEqual(HOST_PLAYBOOK.stages.map(item => [item.id, item.allowedRoles.join('+'), `${item.limits.maxTasks}/${item.limits.maxScoutPasses}/${item.limits.maxParallel}`, item.exitCriteria.join('+')]), [
    ['intake', 'lead', '3/0/1', 'brief_ready+host_constraints_ready'],
    ['discover', 'lead+scout', '12/2/3', 'host_concept_proposed'],
    ['qualify', 'lead+scout', '8/1/3', 'host_concept_planned'],
    ['engage', 'lead+partnerships', '12/0/3', 'outreach_prepared'],
    ['build', 'lead+producer', '6/0/2', 'concept_drafted'],
    ['promote', 'lead+producer', '6/0/2', 'campaign_launched'],
    ['learn', 'lead', '3/0/1', ''],
  ]);
});

test('every criterion a playbook uses is defined, and every defined criterion is used', () => {
  const used = new Set(Object.values(PLAYBOOKS).flatMap(playbook => playbook.stages.flatMap(item => item.exitCriteria)));
  for (const id of used) assert.ok(Object.hasOwn(EXIT_CRITERIA, id), `${id} must be defined`);
  for (const id of Object.keys(EXIT_CRITERIA)) assert.ok(used.has(id), `${id} is defined but no stage uses it`);
  for (const playbook of Object.values(PLAYBOOKS)) {
    assert.ok(playbook.stages.every(item => item.allowedRoles.includes('lead')), `${playbook.id}: Lead coordinates every stage`);
  }
});

// --- One unit test per exit criterion --------------------------------------

test('brief_ready needs a brief with audience, regions and date window', () => {
  assert.equal(met('brief_ready', state()), true);
  assert.equal(met('brief_ready', state({ brief: null })), false);
  const missing = EXIT_CRITERIA.brief_ready(state({ brief: { ...brief, geography: ' ', to: '' } }));
  assert.equal(missing.met, false);
  assert.match(missing.detail, /missing: geography, to/);
});

test('host_constraints_ready needs a format or guest count', () => {
  assert.equal(met('host_constraints_ready', state()), false);
  assert.equal(met('host_constraints_ready', state({ brief: { ...brief, preferences: { formats: 'Dinner' } } })), true);
  assert.equal(met('host_constraints_ready', state({ brief: { ...brief, preferences: { guestCount: '60' } } })), true);
  assert.equal(met('host_constraints_ready', state({ brief: { ...brief, preferences: { formats: '  ' } } })), false);
  assert.equal(met('host_constraints_ready', state({ brief: null })), false);
});

test('candidates_found counts evidence-backed, non-historical, non-host candidates', () => {
  const backed = Array.from({ length: CRITERIA_THRESHOLDS.minCandidates }, () => opportunity());
  assert.equal(met('candidates_found', state({ opportunities: backed })), true);
  assert.equal(met('candidates_found', state({ opportunities: backed.slice(1) })), false);
  const notCounted = [opportunity({ evidenceIds: ['brief:1'] }), opportunity({ state: 'historical' }), opportunity({ action: 'host' })];
  const result = EXIT_CRITERIA.candidates_found(state({ opportunities: [...backed.slice(1), ...notCounted] }));
  assert.equal(result.met, false);
  assert.match(result.detail, /^2 candidate events with source evidence; 3 needed\.$/);
});

test('shortlist_ready needs a planned attend, sponsor or speak decision with enough fit', () => {
  const planned = opportunity({ action: 'sponsor', state: 'planned', fit: 60 });
  assert.equal(met('shortlist_ready', state({ opportunities: [planned] })), true);
  assert.equal(met('shortlist_ready', state({ opportunities: [{ ...planned, fit: 59 }] })), false);
  assert.equal(met('shortlist_ready', state({ opportunities: [{ ...planned, fit: null }] })), false, 'an unknown fit is not a pass');
  assert.equal(met('shortlist_ready', state({ opportunities: [{ ...planned, state: 'needs_review' }] })), false);
  assert.equal(met('shortlist_ready', state({ opportunities: [{ ...planned, action: 'research' }] })), false);
  assert.equal(met('shortlist_ready', state({ opportunities: [{ ...planned, action: 'speak', state: 'active' }] })), true);
});

test('host_concept_proposed needs an owned event concept', () => {
  assert.equal(met('host_concept_proposed', state({ opportunities: [opportunity()] })), false);
  assert.equal(met('host_concept_proposed', state({ opportunities: [opportunity({ action: 'host', state: 'proposal' })] })), true);
});

test('host_concept_planned needs the owned concept to be planned', () => {
  assert.equal(met('host_concept_planned', state({ opportunities: [opportunity({ action: 'host', state: 'proposal' })] })), false);
  assert.equal(met('host_concept_planned', state({ opportunities: [opportunity({ action: 'host', state: 'planned' })] })), true);
  assert.equal(met('host_concept_planned', state({ opportunities: [opportunity({ action: 'sponsor', state: 'planned' })] })), false);
});

test('outreach_prepared needs a finished Partnerships task with a draft or an interpreted reply', () => {
  const drafted = task({ assignedRole: 'partnerships', result: { toolCalls: { outreachDrafts: [{ subject: 'Hello' }], replySummaries: [] } } });
  const interpreted = task({ assignedRole: 'partnerships', result: { toolCalls: { outreachDrafts: [], replySummaries: [{ messageId: 'm1' }] } } });
  assert.equal(met('outreach_prepared', state({ tasks: [drafted] })), true);
  assert.equal(met('outreach_prepared', state({ tasks: [interpreted] })), true);
  assert.equal(met('outreach_prepared', state({ tasks: [{ ...drafted, status: 'failed' }] })), false);
  assert.equal(met('outreach_prepared', state({ tasks: [task({ assignedRole: 'partnerships', result: { toolCalls: { outreachDrafts: [], replySummaries: [] } } })] })), false);
  assert.equal(met('outreach_prepared', state({ tasks: [{ ...drafted, assignedRole: 'lead' }] })), false);
  assert.doesNotMatch(EXIT_CRITERIA.outreach_prepared(state({ tasks: [drafted] })).detail, /sent/i, 'drafted outreach is never described as sent');
});

test('concept_drafted needs a finished Producer task whose opportunity has a draft', () => {
  const producer = task({ assignedRole: 'producer', opportunityId: 'opp_concept' });
  assert.equal(met('concept_drafted', state({ tasks: [producer], drafts: [draft('opp_concept')] })), true);
  assert.equal(met('concept_drafted', state({ tasks: [producer], drafts: [] })), false);
  assert.equal(met('concept_drafted', state({ tasks: [producer], drafts: [draft('opp_other')] })), false, 'a draft from outside the project does not count');
  assert.equal(met('concept_drafted', state({ tasks: [{ ...producer, status: 'running' }], drafts: [draft('opp_concept')] })), false);
});

test('campaign_launched needs an approved campaign action that ran; a simulated run counts', () => {
  const action = (overrides: Partial<ProjectCampaignAction> = {}): ProjectCampaignAction => ({ approvalId: 'approval_1', kind: 'post_social', status: 'pending', executed: false, simulated: false, ...overrides });
  const none = EXIT_CRITERIA.campaign_launched(state());
  assert.equal(none.met, false);
  assert.match(none.detail, /Have Campaign prepare the campaign/);

  const pending = EXIT_CRITERIA.campaign_launched(state({ campaignActions: [action()] }));
  assert.equal(pending.met, false, 'drafting or requesting approval is not a launch');
  assert.match(pending.detail, /1 campaign action waiting for your approval/);

  const scheduled = EXIT_CRITERIA.campaign_launched(state({ campaignActions: [action({ status: 'approved' })] }));
  assert.equal(scheduled.met, false, 'approved but not yet run is not a launch');
  assert.match(scheduled.detail, /scheduled/);

  assert.equal(met('campaign_launched', state({ campaignActions: [action({ status: 'rejected' }), action({ status: 'failed' })] })), false);

  const simulated = EXIT_CRITERIA.campaign_launched(state({ campaignActions: [action(), action({ kind: 'publish_event', status: 'executed', executed: true, simulated: true })] }));
  assert.equal(simulated.met, true);
  assert.match(simulated.detail, /1 approved campaign action ran \(simulated; nothing was published\)/);

  const real = EXIT_CRITERIA.campaign_launched(state({ campaignActions: [action({ status: 'executed', executed: true })] }));
  assert.equal(real.met, true);
  assert.doesNotMatch(real.detail, /simulated/);
});

// --- Against the real repository --------------------------------------------

test('seeded playbooks drive a real sponsor project from Intake to Discover', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'playbooks-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  ensurePlaybooks();
  assert.deepEqual(readPlaybook('sponsor-v1'), SPONSOR_PLAYBOOK);
  assert.deepEqual(readPlaybook('host-v1'), HOST_PLAYBOOK);

  const workspaceId = createGuestSession().workspaceId;
  const project = createProject(workspaceId, { playbookId: SPONSOR_PLAYBOOK.id, goal: 'Sponsor 3 AI infra events in SF in Q1', budget: { amount: 15000, currency: 'USD' } });
  assert.deepEqual(projectStageProgress(workspaceId, project.id).criteria.map(item => item.met), [false]);
  assert.throws(() => advanceProjectStage(workspaceId, project.id, { toStage: 'discover' }), ProjectStageError);

  saveBrief(workspaceId, brief, 0);
  const progress = projectStageProgress(workspaceId, project.id);
  assert.equal(progress.stage?.name, 'Intake');
  assert.deepEqual(progress.criteria, [{ id: 'brief_ready', met: true, detail: 'The brief names the audience, regions and date window.' }]);
  assert.equal(advanceProjectStage(workspaceId, project.id, { toStage: 'discover', expectedStage: 'intake' }).project.stage, 'discover');
  assert.throws(() => advanceProjectStage(workspaceId, project.id, { toStage: 'qualify' }), /0 candidate events with source evidence; 3 needed/);
});
