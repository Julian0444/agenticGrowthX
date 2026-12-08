import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentActivityItem } from '../lib/contracts/agent-activity';
import type { ProjectSummary } from '../lib/contracts/project';
import { currentStep, journeySteps, nextForYou, type JourneyInput } from '../lib/studio/journey';

const STAGES = ['intake', 'discover', 'qualify', 'engage', 'build', 'promote', 'learn'].map(id => ({ id, name: id[0].toUpperCase() + id.slice(1) }));

function project(stage: string, criteria: ProjectSummary['criteria'] = []): ProjectSummary {
  return {
    project: { id: 'p1', goal: 'Sponsor AI infra events' } as ProjectSummary['project'],
    kind: 'sponsor', stages: STAGES, stageIndex: STAGES.findIndex(item => item.id === stage), criteria,
  };
}
const task = (role: AgentActivityItem['role']): AgentActivityItem => ({ taskId: role, role, status: 'running', objective: '', opportunityId: null, opportunityTitle: null, projectId: 'p1', projectGoal: null, updatedAt: '' });
const input = (overrides: Partial<JourneyInput>): JourneyInput => ({ project: project('discover'), active: [], questions: [], pendingApprovals: 0, briefPassed: false, started: true, ...overrides });

test('project stages map onto the six steps, with feedback before launch until a brief passes', () => {
  assert.equal(currentStep(project('intake'), false), 'brief');
  assert.equal(currentStep(project('discover'), false), 'find');
  assert.equal(currentStep(project('qualify'), false), 'rank');
  assert.equal(currentStep(project('engage'), false), 'reach');
  assert.equal(currentStep(project('build'), false), 'feedback');
  assert.equal(currentStep(project('build'), true), 'launch');
  const steps = journeySteps(project('qualify'), false);
  assert.deepEqual(steps.map(item => item.status), ['done', 'done', 'current', 'upcoming', 'upcoming', 'upcoming']);
  assert.equal(journeySteps(project('engage'), true).find(item => item.id === 'feedback')?.status, 'done', 'a passed brief counts even before launch');
});

test('working names the people, not the job titles, once each', () => {
  const next = nextForYou(input({ active: [task('web_scout'), task('qualifier'), task('lead')] }));
  assert.equal(next.kind, 'working');
  assert.match(next.body, /^Atlas is searching the web for events and Noa is planning the next step\./);
});

test('a question, then drafts to approve, come before anything else', () => {
  const question = { taskId: 't', role: 'lead' as const, question: 'Thursday or Friday?', options: [], opportunityTitle: null, projectGoal: 'Sponsor AI infra events', askedAt: '' };
  assert.equal(nextForYou(input({ questions: [question], pendingApprovals: 2, active: [task('lead')] })).kind, 'answer');
  const approve = nextForYou(input({ pendingApprovals: 2, active: [task('lead')] }));
  assert.equal(approve.kind, 'approve');
  assert.match(approve.title, /2 drafts/);
  const other = { ...question, projectGoal: 'Another project' };
  assert.notEqual(nextForYou(input({ questions: [other] })).kind, 'answer', 'another project\'s question is not shown here');
});

test('an idle stage that cannot finish says why and offers to move on; a finished one offers the next stage', () => {
  const stuck = nextForYou(input({ project: project('discover', [{ id: 'candidates_found', met: false, detail: '2 candidate events with source evidence; 3 needed.' }]) }));
  assert.equal(stuck.kind, 'stuck');
  assert.match(stuck.body, /2 candidate events.*3 needed/);
  assert.equal(stuck.moveTo?.id, 'qualify');
  const ready = nextForYou(input({ project: project('qualify', [{ id: 'shortlist_ready', met: true, detail: 'ok' }]) }));
  assert.equal(ready.kind, 'advance');
  assert.equal(ready.moveTo?.id, 'engage');
});

test('before the first run, after outreach, and after a passed brief', () => {
  assert.equal(nextForYou(input({ started: false, project: project('intake') })).kind, 'start');
  assert.equal(nextForYou(input({ project: project('build') })).kind, 'feedback');
  const promote = nextForYou(input({ project: project('build'), briefPassed: true }));
  assert.equal(promote.kind, 'promote');
  assert.equal(promote.moveTo?.id, 'promote');
});

test('the Promote stage is the last step: waiting posts, a stuck campaign, then done', () => {
  assert.equal(currentStep(project('promote'), false), 'launch', 'Promote shows even without a passed brief');
  assert.equal(nextForYou(input({ project: project('promote'), pendingApprovals: 2 })).kind, 'approve');
  const stuck = nextForYou(input({ project: project('promote', [{ id: 'campaign_launched', met: false, detail: 'Have Campaign Launcher plan the promotion.' }]) }));
  assert.equal(stuck.kind, 'stuck');
  assert.match(stuck.body, /Campaign Launcher/);
  const done = nextForYou(input({ project: project('learn'), briefPassed: true }));
  assert.equal(done.kind, 'done');
  assert.equal(nextForYou(input({ project: project('learn'), briefPassed: true, active: [task('analyst')] })).kind, 'done', 'the ending stays while Noa writes the report');
  assert.ok(journeySteps(project('learn'), true).every(step => step.status === 'done'), 'every step is done after Promote');
});
