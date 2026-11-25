import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase } from '@growthx/storage';
import type { CompanyBrand } from '../lib/contracts/company-brand';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import type { AnthropicModelClient, AnthropicResponse } from '../lib/server/agents/model-client';
import { runNextTask, type CoverGenerator } from '../lib/server/pipeline/task-host';
import {
  createDemoSession,
  createOpportunity,
  createRun,
  readWorkspaceSnapshot,
  saveBrief,
  saveCompanyBrand,
} from '../lib/server/workspace/repository';

const fixedNow = () => new Date('2026-09-28T12:00:00.000Z');

const brief: ResearchBrief = {
  company: 'Example Co', website: 'https://example.com', objective: 'partnerships', audience: 'Infrastructure founders',
  topics: 'AI infrastructure', geography: 'San Francisco', from: '2026-10-01', to: '2026-12-31',
  budget: '2000', currency: 'USD', constraints: '',
};

const brand: CompanyBrand = {
  submissionId: 'sub_test', sourceUrl: 'https://example.com', status: 'completed', name: 'Example Co', logoUrl: null,
  palette: [{ name: 'Ink', hex: '#111111' }], displayFont: 'Geist', bodyFont: 'Geist', tone: ['precise'],
  signature: 'Calm engineering', audience: ['Infrastructure founders'], extractedAt: '2026-09-28T12:00:00.000Z', error: null,
};

const draft = {
  title: 'Infrastructure Supper Club',
  description: 'A private, nonbinding dinner concept for infrastructure founders to compare notes.',
  audience: 'Infrastructure founders', format: 'Dinner', agenda: '18:00 Arrivals; 18:30 Dinner; 20:00 Discussion; 21:00 Close.',
  host: 'Example Co', cta: 'Request an invitation.', date: '', timezone: '', location: '',
  productionBrief: 'Private and nonbinding. Venue, date and costs are unconfirmed.',
  experience: {
    venue: 'A quiet private room.', guests: 'Twenty founders.', atmosphere: 'Warm and focused.',
    artDirection: 'Overhead still life of a long dinner table, soft window light.', foodAndDrink: 'Seasonal set menu.',
    budgetGuidance: 'Planning ranges only; no quotes.',
  },
  coverImageUrl: '',
  sourceRefs: ['brief:1'],
};

function response(content: AnthropicResponse['content']): AnthropicResponse {
  return { id: 'msg_test', type: 'message', role: 'assistant', model: 'test-model', content, stop_reason: 'tool_use' };
}

function producerClient(): AnthropicModelClient {
  const responses: AnthropicResponse[] = [
    response([{ type: 'tool_use', id: 'draft', name: 'proposeDraftRevision', input: draft }]),
    response([{ type: 'tool_use', id: 'done', name: 'completeTask', input: {
      summary: 'Drafted a private conditional concept.', findings: ['The concept is grounded in the brief.'],
      confidence: 'medium', blockers: [], nextRecommendedAction: 'wait',
    } }]),
  ];
  return {
    model: 'test-model',
    async createMessage() {
      const next = responses.shift();
      if (!next) throw new Error('Scripted model exhausted.');
      return next;
    },
  } as unknown as AnthropicModelClient;
}

function stubCovers(fail = false): CoverGenerator & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async generate({ fields }) {
      calls.push(fields.title);
      if (fail) throw new Error('Image generation unavailable in tests.');
      return { id: 'c0ffee0000000000000000ab', prompt: `Cover for ${fields.title}`, url: '/api/covers/c0ffee0000000000000000ab', provider: 'stub' };
    },
  };
}

/** A temporary workspace with a brief, a completed brand and one queued Producer task. */
function producerWorkspace(t: { after: (fn: () => void) => void }): { workspaceId: string; opportunityId: string } {
  const directory = mkdtempSync(join(tmpdir(), 'task-host-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  const workspaceId = createDemoSession().workspaceId;
  saveBrief(workspaceId, brief, 0);
  saveCompanyBrand(workspaceId, brand);
  const opportunity = createOpportunity(workspaceId, { title: 'Owned dinner', action: 'host', state: 'proposal', rationale: 'Proposed from the brief.', evidenceIds: ['brief:1'] });
  createRun(workspaceId, { opportunityId: opportunity.id, initialRole: 'producer', idempotencyKey: `task-host-${opportunity.id}` });
  return { workspaceId, opportunityId: opportunity.id };
}

test('task host runs a Producer task and applies the cover after-effect with a stubbed generator', async (t) => {
  const { workspaceId, opportunityId } = producerWorkspace(t);
  const covers = stubCovers();
  const result = await runNextTask({ workerId: 'test-host', leaseMs: 60_000, modelClient: producerClient, coverGenerator: covers, now: fixedNow });

  assert.equal(result.outcome, 'processed');
  assert.ok(result.outcome === 'processed' && result.taskStatus === 'succeeded', `task should succeed: ${result.outcome === 'processed' ? result.error : ''}`);
  assert.equal(result.outcome === 'processed' ? result.coverError : undefined, undefined);
  assert.deepEqual(covers.calls, [draft.title]);
  const snapshot = readWorkspaceSnapshot(workspaceId);
  const saved = snapshot.drafts.find(item => item.opportunityId === opportunityId);
  assert.equal(saved?.fields.coverImageUrl, '/api/covers/c0ffee0000000000000000ab');
  assert.equal(saved?.fields.coverSource, 'generated');
  const ready = snapshot.events.find(event => event.kind === 'preview.provisioned' && event.metadata.generatedCover === 'c0ffee0000000000000000ab');
  assert.equal(ready?.metadata.provider, 'stub');
  assert.match(String(ready?.metadata.url), /^\/preview\/[a-f0-9]+$/);
});

test('task host skips covers when no generator is injected', async (t) => {
  const { workspaceId, opportunityId } = producerWorkspace(t);
  const result = await runNextTask({ workerId: 'test-host', leaseMs: 60_000, modelClient: producerClient, now: fixedNow });
  assert.ok(result.outcome === 'processed' && result.taskStatus === 'succeeded');
  const saved = readWorkspaceSnapshot(workspaceId).drafts.find(item => item.opportunityId === opportunityId);
  assert.equal(saved?.fields.coverSource, undefined);
  assert.equal(saved?.fields.coverImageUrl, '');
});

test('a failed cover keeps the saved draft and records cover.failed', async (t) => {
  const { workspaceId } = producerWorkspace(t);
  const result = await runNextTask({ workerId: 'test-host', leaseMs: 60_000, modelClient: producerClient, coverGenerator: stubCovers(true), now: fixedNow });
  assert.ok(result.outcome === 'processed' && result.taskStatus === 'succeeded');
  assert.match(result.coverError ?? '', /unavailable in tests/);
  const snapshot = readWorkspaceSnapshot(workspaceId);
  assert.equal(snapshot.drafts.length, 1);
  assert.ok(snapshot.events.some(event => event.kind === 'cover.failed'));
});

test('task host reports idle when no task is queued', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'task-host-idle-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  createDemoSession();
  assert.deepEqual(await runNextTask({ workerId: 'test-host', leaseMs: 60_000 }), { outcome: 'idle' });
});

test('both hosts run tasks through the shared task host, not their own dispatch loop', () => {
  for (const host of ['cloudflare/worker.ts', 'scripts/run-agent-worker.ts']) {
    const source = readFileSync(join(process.cwd(), host), 'utf8');
    assert.match(source, /import \{[^}]*\brunNextTask\b[^}]*\} from '\.\.\/lib\/server\/pipeline\/task-host';/, `${host} must import runNextTask`);
    assert.doesNotMatch(source, /\bdispatchClaimedTask\b|\bclaimNextTask\b/, `${host} must not claim or dispatch tasks directly`);
  }
});
