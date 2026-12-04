import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import { closeDatabase, database } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { ClaudeAgentSdkClient, SDK_SERVER, sdkEnvironment, type AgentSdkModule } from '../lib/server/agents/claude-sdk-client';
import { dispatchClaimedTask } from '../lib/server/agents/dispatcher';
import { zodShape } from '../lib/server/agents/json-schema-zod';
import { AgentModelRequestError } from '../lib/server/agents/model-client';
import { ModelChain, configuredProviders, defaultModelClient, isProviderFailure, providerDown, resetProviderHealth } from '../lib/server/agents/model-providers';
import { OpenRouterModelClient } from '../lib/server/agents/openrouter-client';
import { getRoleDefinition } from '../lib/server/agents/roles';
import { recordMetrics } from '../lib/server/analytics/metrics';
import { latestReport } from '../lib/server/analytics/reports';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { claimNextTask, completeAgentTask, createGuestSession, createProject, createRun, readWorkspaceSnapshot, saveBrief } from '../lib/server/workspace/repository';

type Step = { tool: string; input: Record<string, unknown> };
type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
type FakeTool = { name: string; shape: Record<string, z.ZodTypeAny>; handler: Handler };

/**
 * A stand-in for @anthropic-ai/claude-agent-sdk: it plays a scripted session,
 * validating each input against the tool's Zod shape the way the SDK's MCP
 * server would, and records the options it was started with.
 */
function fakeSdk(script: Step[], ending: Record<string, unknown> = { subtype: 'success', is_error: false, result: 'done' }) {
  const seen = { options: undefined as Record<string, unknown> | undefined, results: [] as Array<{ tool: string; text: string; isError: boolean }> };
  const sdk: AgentSdkModule = {
    tool: (name, _description, shape, handler) => ({ name, shape, handler }),
    createSdkMcpServer: options => ({ tools: options.tools }),
    query: ({ options }) => {
      seen.options = options;
      const tools = ((options.mcpServers as Record<string, { tools: FakeTool[] }>)[SDK_SERVER]).tools;
      return (async function* () {
        for (const step of script) {
          const spec = tools.find(item => item.name === step.tool)!;
          // Like the SDK's MCP server: input that fails the Zod shape is rejected before the handler runs.
          const parsed = z.object(spec.shape).safeParse(step.input);
          const output = parsed.success ? await spec.handler(step.input) : { content: [{ text: `Invalid input: ${parsed.error.message}` }], isError: true };
          seen.results.push({ tool: step.tool, text: output.content[0].text, isError: output.isError === true });
          yield { type: 'assistant' };
        }
        yield { type: 'result', num_turns: script.length, total_cost_usd: 0, ...ending };
      })();
    },
  };
  return { sdk, seen };
}

function setupWorkspace(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'claude-sdk-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    resetProviderHealth();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH; else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const workspaceId = createGuestSession().workspaceId;
  const brief: ResearchBrief = { company: 'Acme', website: 'https://acme.example', objective: 'awareness', audience: 'AI engineers', topics: 'AI agents', geography: 'San Francisco', from: '2027-01-01', to: '2027-06-30', budget: '8000', currency: 'USD', constraints: '' };
  saveBrief(workspaceId, brief, 0);
  const project = createProject(workspaceId, { playbookId: 'host-v6', goal: 'Host a builders dinner', budget: { amount: 8000, currency: 'USD' } });
  database().prepare(`UPDATE projects SET stage = 'learn' WHERE id = ?`).run(project.id);
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND status = 'queued'`).run(workspaceId);
  recordMetrics(workspaceId, { projectId: project.id }, [
    { metric: 'registration', value: 1, source: 'luma', sourceRef: 'a', occurredAt: '2026-11-20T02:00:00.000Z' },
    { metric: 'registration', value: 1, source: 'luma', sourceRef: 'b', occurredAt: '2026-11-20T02:00:00.000Z' },
    { metric: 'cost', value: 900, unit: 'USD', source: 'approval', sourceRef: 'venue', occurredAt: '2026-11-20T02:00:00.000Z' },
  ]);
  createRun(workspaceId, { idempotencyKey: `report-${Date.now()}`, initialRole: 'analyst', objective: 'Write the post-event report for the builders dinner.', projectId: project.id });
  const lease = claimNextTask('worker-sdk');
  assert.ok(lease && lease.assignedRole === 'analyst');
  return { workspaceId, project, lease };
}

const REPORT = { summary: 'Two people registered. Recorded spend was $900, so the cost was $450 per registration. Meetings are not recorded yet.', highlights: [], lessons: [] };
const DONE = { summary: 'Report written.', findings: [], confidence: 'medium', blockers: [], nextRecommendedAction: 'none' };
const NOW = () => new Date('2026-12-01T12:00:00.000Z');

test('every role tool schema converts to a Zod shape the SDK accepts', () => {
  for (const role of ['lead', 'web_scout', 'qualifier', 'prospector', 'partnerships', 'producer', 'campaign', 'analyst'] as const) {
    for (const spec of getRoleDefinition(role).tools) assert.doesNotThrow(() => z.object(zodShape(spec.input_schema)), `${role}.${spec.name}`);
  }
  const shape = z.object(zodShape({ type: 'object', properties: { label: { type: 'string', enum: ['a', 'b'] }, count: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } }, note: { type: ['string', 'null'] } }, required: ['label'] }));
  assert.deepEqual(shape.parse({ label: 'a', tags: ['x'], note: null }), { label: 'a', tags: ['x'], note: null });
  assert.throws(() => shape.parse({ label: 'c' }), 'enums are enforced');
  assert.throws(() => shape.parse({}), 'required fields are enforced');
});

test('the SDK session is walled off: no built-in tools, no settings, no credentials', () => {
  const env = sdkEnvironment({ PATH: '/bin', HOME: '/home/x', OPENROUTER_API_KEY: 'sk-or', EXA_API_KEY: 'exa', RESEND_API_KEY: 're', ANTHROPIC_API_KEY: 'sk-ant', NODE_TLS_REJECT_UNAUTHORIZED: '0' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/home/x' }, 'only what it needs to run and find the Claude login');
  assert.equal(sdkEnvironment({ PATH: '/bin', ANTHROPIC_API_KEY: 'sk-ant', CLAUDE_SDK_USE_API_KEY: 'true' }).ANTHROPIC_API_KEY, 'sk-ant', 'an API key only when asked for');
});

test('runs a real agent task end to end through the Claude Agent SDK', async (t) => {
  const { workspaceId, project, lease } = setupWorkspace(t);
  const { sdk, seen } = fakeSdk([
    { tool: 'readMetrics', input: {} },
    { tool: 'writeReport', input: { summary: 'Two people registered at $500 per registration.', highlights: [], lessons: [] } },
    { tool: 'writeReport', input: REPORT },
    { tool: 'completeTask', input: { summary: 'Report written.', findings: [{ nested: true }], confidence: 'medium', blockers: [], nextRecommendedAction: 'none' } },
    { tool: 'completeTask', input: DONE },
  ]);
  const client = new ClaudeAgentSdkClient({ loadSdk: async () => sdk, env: { PATH: '/bin', HOME: '/home/x', OPENROUTER_API_KEY: 'sk-or-secret' } });
  await dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: () => undefined }, client, now: NOW });

  assert.equal(readWorkspaceSnapshot(workspaceId).tasks.find(task => task.id === lease.id)?.status, 'succeeded');
  assert.match(latestReport(workspaceId, project.id)!.summary, /\$450 per registration/);
  const options = seen.options!;
  assert.deepEqual(options.tools, [], 'every built-in tool is removed');
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.strictMcpConfig, true);
  assert.equal(options.persistSession, false);
  assert.ok((options.allowedTools as string[]).every(name => name.startsWith(`mcp__${SDK_SERVER}__`)));
  assert.ok((options.allowedTools as string[]).includes(`mcp__${SDK_SERVER}__writeReport`));
  assert.equal(JSON.stringify(options.env).includes('sk-or-secret'), false, 'no provider key reaches the SDK process');
  // The runtime's own checks still apply to every call.
  assert.match(seen.results[1].text, /does not match the computed 450 USD/);
  assert.equal(seen.results[1].isError, true);
  assert.equal(seen.results[3].isError, true, 'an invalid final result is sent back for correction');
  assert.match(seen.results[4].text, /task is complete/);
});

test('the tool budget holds inside an SDK session', async (t) => {
  const { lease } = setupWorkspace(t);
  const max = getRoleDefinition('analyst').maxToolCalls;
  const { sdk, seen } = fakeSdk([...Array.from({ length: max + 2 }, () => ({ tool: 'readMetrics', input: {} })), { tool: 'completeTask', input: DONE }]);
  await dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: () => undefined }, client: new ClaudeAgentSdkClient({ loadSdk: async () => sdk }), now: NOW });
  assert.equal(seen.results.filter(item => item.tool === 'readMetrics' && !item.isError).length, max, 'calls past the budget do not run');
  assert.match(seen.results[max].text, /tool budget for this task is used up/);
});

test('auto falls back to OpenRouter when the Claude SDK is not signed in, and remembers it', async (t) => {
  const { workspaceId, project, lease } = setupWorkspace(t);
  const { sdk } = fakeSdk([], { subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
  const requests: unknown[] = [];
  const replies = [
    { choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'r', type: 'function', function: { name: 'writeReport', arguments: JSON.stringify(REPORT) } }] } }] },
    { choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'd', type: 'function', function: { name: 'completeTask', arguments: JSON.stringify(DONE) } }] } }] },
  ];
  const fetcher = (async (_url: string, init: RequestInit) => { requests.push(init.body); return new Response(JSON.stringify(replies.shift())); }) as unknown as typeof fetch;
  const sdkClient = new ClaudeAgentSdkClient({ loadSdk: async () => sdk });
  const chain = new ModelChain([sdkClient, new OpenRouterModelClient({ apiKey: 'sk-or-test', model: 'anthropic/claude-opus-5-5', fetcher })]);
  await dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: () => undefined }, client: chain, now: NOW });
  assert.equal(readWorkspaceSnapshot(workspaceId).tasks.find(task => task.id === lease.id)?.status, 'succeeded');
  assert.match(latestReport(workspaceId, project.id)!.summary, /\$450 per registration/);
  assert.equal(requests.length, 2, 'OpenRouter ran the task');
  assert.equal(providerDown(sdkClient.model), true, 'the failed provider is skipped for a while');
});

test('a task failure is not retried on another provider', async (t) => {
  const { lease } = setupWorkspace(t);
  const { sdk } = fakeSdk([{ tool: 'readMetrics', input: {} }], { subtype: 'error_max_turns', is_error: true, errors: [] });
  let openRouterCalls = 0;
  const fetcher = (async () => { openRouterCalls += 1; return new Response('{}'); }) as unknown as typeof fetch;
  const chain = new ModelChain([new ClaudeAgentSdkClient({ loadSdk: async () => sdk }), new OpenRouterModelClient({ apiKey: 'k', model: 'm/x', fetcher })]);
  const failures: string[] = [];
  await assert.rejects(dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: (_w, _t, _o, error) => { failures.push(error); } }, client: chain, now: NOW }), /limit of \d+ model turns/);
  assert.equal(openRouterCalls, 0);
  assert.equal(failures.length, 1, 'the task is failed once, on the provider that ran it');
  assert.match(failures[0], /limit of \d+ model turns/);
});

test('provider selection: auto tries the Claude SDK first, then OpenRouter', () => {
  assert.deepEqual(configuredProviders({ AGENT_MODEL_PROVIDER: 'auto', OPENROUTER_API_KEY: 'k', OPENROUTER_MODEL: 'm/x' }), ['claude-agent-sdk', 'openrouter']);
  assert.deepEqual(configuredProviders({ AGENT_MODEL_PROVIDER: 'auto' }), ['claude-agent-sdk']);
  assert.deepEqual(configuredProviders({ AGENT_MODEL_PROVIDER: 'claude-agent-sdk', OPENROUTER_API_KEY: 'k' }), ['claude-agent-sdk']);
  assert.deepEqual(configuredProviders({ OPENROUTER_API_KEY: 'k' }), ['openrouter'], 'unset keeps the earlier behavior');
  assert.deepEqual(configuredProviders({ AGENT_MODEL_PROVIDER: 'stub', OPENROUTER_API_KEY: 'k' }), []);
  assert.ok(defaultModelClient({ AGENT_MODEL_PROVIDER: 'auto', OPENROUTER_API_KEY: 'k', OPENROUTER_MODEL: 'm/x' }) instanceof ModelChain);
  assert.equal(isProviderFailure(new AgentModelRequestError('no login', 401, false)), true);
  assert.equal(isProviderFailure(new AgentModelRequestError('cut off', 200, false)), false);
  assert.equal(isProviderFailure(new Error('The role reached its limit')), false);
});

test('a stalled SDK session times out and the task moves to the next provider', async (t) => {
  const { workspaceId, lease } = setupWorkspace(t);
  const stalled: AgentSdkModule = {
    tool: (name, _description, shape, handler) => ({ name, shape, handler }),
    createSdkMcpServer: options => ({ tools: options.tools }),
    query: ({ options }) => (async function* () {
      // Never yields a result; ends only when the client aborts it.
      await new Promise<void>(resolve => (options.abortController as AbortController).signal.addEventListener('abort', () => resolve()));
    })(),
  };
  const replies = [
    { choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'r', type: 'function', function: { name: 'writeReport', arguments: JSON.stringify(REPORT) } }] } }] },
    { choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'd', type: 'function', function: { name: 'completeTask', arguments: JSON.stringify(DONE) } }] } }] },
  ];
  const fetcher = (async () => new Response(JSON.stringify(replies.shift()))) as unknown as typeof fetch;
  const chain = new ModelChain([new ClaudeAgentSdkClient({ loadSdk: async () => stalled, timeoutMs: 1_000 }), new OpenRouterModelClient({ apiKey: 'k', model: 'anthropic/claude-opus-5-5', fetcher })]);
  await dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: () => undefined }, client: chain, now: NOW });
  assert.equal(readWorkspaceSnapshot(workspaceId).tasks.find(task => task.id === lease.id)?.status, 'succeeded', 'OpenRouter finished the task after the SDK timed out');
});
