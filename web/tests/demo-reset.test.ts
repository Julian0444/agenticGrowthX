import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database } from '@growthx/storage';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { createGuestSession, createProject, moveProjectToStage, stopWorkspaceWork } from '../lib/server/workspace/repository';

test('demo reset pauses every project and cancels unfinished work, only in that workspace', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'demo-reset-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const budget = { amount: 5000, currency: 'USD' };
  const mine = createGuestSession().workspaceId;
  const other = createGuestSession().workspaceId;
  // Moving into a stage queues a Lead decision, like a running project.
  for (const workspaceId of [mine, other]) moveProjectToStage(workspaceId, createProject(workspaceId, { playbookId: 'sponsor-v3', goal: 'Sponsor AI events in SF', budget }).id, 'discover');
  const open = (workspaceId: string) => Number((database().prepare(`SELECT COUNT(*) AS n FROM tasks WHERE workspace_id = ? AND status IN ('queued', 'running')`).get(workspaceId) as { n: number }).n);
  assert.ok(open(mine) > 0, 'a running project has queued work');

  const stopped = stopWorkspaceWork(mine);
  assert.equal(stopped.pausedProjects, 1);
  assert.equal(open(mine), 0);
  assert.equal((database().prepare('SELECT status FROM projects WHERE workspace_id = ?').get(mine) as { status: string }).status, 'paused');
  assert.ok(open(other) > 0, 'another workspace keeps running');
});
