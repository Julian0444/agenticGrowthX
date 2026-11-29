import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database, transaction } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { isEventAction } from '../lib/contracts/event-actions';
import { startEventAction } from '../lib/server/pipeline/event-actions';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { createGuestSession, createProject, ensureDiscoveredOpportunity, saveBrief } from '../lib/server/workspace/repository';

test('an action on one event starts the agent for that job, with fixed instructions', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'event-actions-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH; else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const workspaceId = createGuestSession().workspaceId;
  const brief: ResearchBrief = { company: 'Acme', website: 'https://acme.example', objective: 'awareness', audience: 'Founders', topics: 'AI infrastructure', geography: 'San Francisco', from: '2027-01-01', to: '2027-07-30', budget: '8000', currency: 'USD', constraints: '' };
  saveBrief(workspaceId, brief, 0);
  const project = createProject(workspaceId, { playbookId: 'sponsor-v6', goal: 'Sponsor an AI infrastructure event', budget: { amount: 8000, currency: 'USD' } });
  database().prepare(`UPDATE projects SET stage = 'discover' WHERE id = ?`).run(project.id);
  const { opportunity } = transaction(() => ensureDiscoveredOpportunity(workspaceId, { discoveredEventId: 'dev_x', title: 'LAUNCH FEST 2027', catalogEditionId: null, action: 'sponsor' }));

  const roles = (['verify', 'qualify', 'contacts', 'outreach'] as const).map(action => {
    const { run, tasks } = startEventAction(workspaceId, { action, opportunityId: opportunity.id, projectId: project.id });
    assert.equal(tasks[0].opportunityId, opportunity.id);
    assert.match(tasks[0].objective, /LAUNCH FEST 2027/);
    return { action, role: tasks[0].assignedRole, project: run.projectId ?? null };
  });
  assert.deepEqual(roles, [
    { action: 'verify', role: 'web_scout', project: project.id },
    { action: 'qualify', role: 'qualifier', project: null },
    { action: 'contacts', role: 'prospector', project: null },
    { action: 'outreach', role: 'partnerships', project: null },
  ], 'the project is attached only when its current stage (Discover) allows the agent');

  const host = transaction(() => ensureDiscoveredOpportunity(workspaceId, { discoveredEventId: 'dev_host', title: 'Our own night', catalogEditionId: null, action: 'host' }));
  assert.throws(() => startEventAction(workspaceId, { action: 'contacts', opportunityId: host.opportunity.id }), /not your own event/);
  assert.throws(() => startEventAction(workspaceId, { action: 'qualify', opportunityId: 'opp_missing' }), /not found/);
  assert.equal(isEventAction('send'), false, 'only the four known actions are accepted');
});
