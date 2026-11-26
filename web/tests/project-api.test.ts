import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import type { ProjectSummary } from '../lib/contracts/project';
import { GET as listRoute, POST as createRoute } from '../app/api/projects/route';
import { GET as detailRoute } from '../app/api/projects/[id]/route';
import { POST as runsRoute } from '../app/api/runs/route';
import { StubModelClient } from '../lib/server/agents/stub-model-client';
import { runNextTask } from '../lib/server/pipeline/task-host';
import { createGuestSession, readProject, saveBrief } from '../lib/server/workspace/repository';
import { DEMO_SESSION_COOKIE } from '../lib/server/workspace/session';

const brief: ResearchBrief = {
  company: 'Acme', website: 'https://acme.example', objective: 'partnerships', audience: 'Platform engineering leads',
  topics: 'AI infrastructure', geography: 'San Francisco', from: '2027-01-01', to: '2027-03-31',
  budget: '15000', currency: 'USD', constraints: '',
};

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'project-api-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  return createGuestSession();
}

const call = (path: string, token: string, body?: unknown) => new Request(`http://localhost:3010${path}`, {
  method: body ? 'POST' : 'GET',
  headers: { cookie: `${DEMO_SESSION_COOKIE}=${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});

test('the projects API creates a sponsor project at Intake and lists its stage progress', async (t) => {
  const session = setup(t);
  const created = await createRoute(call('/api/projects', session.token, { kind: 'sponsor', goal: 'Sponsor 3 AI infra events in SF in Q1', budget: { amount: 15000, currency: 'USD' } }));
  assert.equal(created.status, 201);
  const { project } = await created.json() as { project: ProjectSummary };
  assert.equal(project.kind, 'sponsor');
  assert.equal(project.project.stage, 'intake');
  assert.equal(project.stageIndex, 0);
  assert.deepEqual(project.stages.map(stage => stage.name), ['Intake', 'Discover', 'Qualify', 'Engage', 'Build', 'Promote', 'Learn']);
  assert.deepEqual(project.criteria.map(item => [item.id, item.met]), [['brief_ready', false]]);

  const listed = await listRoute(call('/api/projects', session.token));
  assert.deepEqual((await listed.json() as { projects: ProjectSummary[] }).projects.map(item => item.project.id), [project.project.id]);
  const detail = await detailRoute(call(`/api/projects/${project.project.id}`, session.token), { params: Promise.resolve({ id: project.project.id }) });
  assert.deepEqual((await detail.json() as { project: { transitions: unknown[] } }).project.transitions, []);
});

test('project requests are validated, and an undecided budget stays unknown', async (t) => {
  const session = setup(t);
  const post = (body: unknown) => createRoute(call('/api/projects', session.token, body));
  assert.equal((await post({ kind: 'investor', goal: 'Something', budget: { amount: 1 } })).status, 400);
  assert.equal((await post({ kind: 'host', goal: ' ', budget: { amount: 1 } })).status, 400);
  assert.equal((await post({ kind: 'host', goal: 'Host a dinner', budget: { amount: -1 } })).status, 400);
  const undecided = await post({ kind: 'host', goal: 'Host a 60-person founder dinner', budget: { amount: null, currency: 'USD' } });
  assert.equal(undecided.status, 201);
  const { project } = await undecided.json() as { project: ProjectSummary };
  assert.equal(project.project.budget.amount, null);
  assert.deepEqual(project.criteria.map(item => item.id), ['brief_ready', 'host_constraints_ready']);
});

test("one workspace cannot list or open another workspace's project", async (t) => {
  const a = setup(t);
  const b = createGuestSession();
  const created = await createRoute(call('/api/projects', a.token, { kind: 'sponsor', goal: 'A private project', budget: { amount: 5000, currency: 'USD' } }));
  const { project } = await created.json() as { project: ProjectSummary };
  assert.deepEqual((await (await listRoute(call('/api/projects', b.token))).json() as { projects: unknown[] }).projects, []);
  assert.equal((await detailRoute(call(`/api/projects/${project.project.id}`, b.token), { params: Promise.resolve({ id: project.project.id }) })).status, 404);
  assert.equal((await listRoute(new Request('http://localhost:3010/api/projects'))).status, 401);
});

test('a project run with the stub model moves the project to Discover', async (t) => {
  const session = setup(t);
  saveBrief(session.workspaceId, brief, 0);
  const created = await createRoute(call('/api/projects', session.token, { kind: 'sponsor', goal: 'Sponsor 3 AI infra events in SF in Q1', budget: { amount: 15000, currency: 'USD' } }));
  const { project } = await created.json() as { project: ProjectSummary };
  const run = await runsRoute(call('/api/runs', session.token, { objective: 'Start this project.', projectId: project.project.id, idempotencyKey: 'start-project' }));
  assert.equal(run.status, 202);
  const result = await runNextTask({ workerId: 'stub-worker', leaseMs: 60_000, modelClient: () => new StubModelClient() });
  assert.ok(result.outcome === 'processed' && result.taskStatus === 'succeeded', result.outcome === 'processed' ? result.error : result.outcome);
  assert.equal(readProject(session.workspaceId, project.project.id).stage, 'discover');

  // In Discover the criteria are not met, so a second stub run leaves the stage alone.
  await runsRoute(call('/api/runs', session.token, { objective: 'Continue this project.', projectId: project.project.id, idempotencyKey: 'continue-project' }));
  await runNextTask({ workerId: 'stub-worker', leaseMs: 60_000, modelClient: () => new StubModelClient() });
  assert.equal(readProject(session.workspaceId, project.project.id).stage, 'discover');
});
