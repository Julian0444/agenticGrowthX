import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database, transaction } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { TEAM_PERSONAS } from '../lib/contracts/agent-activity';
import { AGENT_ROLES } from '../lib/contracts/agent-workspace';
import { startEventAction } from '../lib/server/pipeline/event-actions';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { claimNextTask, createGuestSession, ensureDiscoveredOpportunity, readAgentActivity, saveBrief } from '../lib/server/workspace/repository';

test('every agent job belongs to exactly one person on the team', () => {
  const covered = TEAM_PERSONAS.flatMap(persona => [...persona.roles]);
  assert.deepEqual([...covered].sort(), [...AGENT_ROLES].sort());
});

test('activity lists running and queued tasks with the event they are about, then what just finished', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-activity-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH; else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const workspaceId = createGuestSession().workspaceId;
  const brief: ResearchBrief = { company: 'Acme', website: 'https://acme.example', objective: 'awareness', audience: 'Founders', topics: 'AI', geography: 'San Francisco', from: '2027-01-01', to: '2027-07-30', budget: '8000', currency: 'USD', constraints: '' };
  saveBrief(workspaceId, brief, 0);
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ?`).run(workspaceId);
  const { opportunity } = transaction(() => ensureDiscoveredOpportunity(workspaceId, { discoveredEventId: 'dev_launch', title: 'LAUNCH FEST 2027', catalogEditionId: null, action: 'sponsor' }));
  startEventAction(workspaceId, { action: 'invitees', opportunityId: opportunity.id });
  startEventAction(workspaceId, { action: 'outreach', opportunityId: opportunity.id });
  claimNextTask('worker-activity');

  const activity = readAgentActivity(workspaceId);
  assert.deepEqual(activity.active.map(item => ({ role: item.role, status: item.status, about: item.opportunityTitle })), [
    { role: 'prospector', status: 'running', about: 'LAUNCH FEST 2027' },
    { role: 'partnerships', status: 'queued', about: 'LAUNCH FEST 2027' },
  ], 'running first, each with the event it is about');

  database().prepare(`UPDATE tasks SET status = 'succeeded', updated_at = ? WHERE status = 'running'`).run(new Date().toISOString());
  const after = readAgentActivity(workspaceId);
  assert.equal(after.active.length, 1);
  assert.equal(after.recent[0].role, 'prospector', 'a finished task shows as just done');
});
