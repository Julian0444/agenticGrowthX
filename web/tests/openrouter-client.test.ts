import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { dispatchClaimedTask } from '../lib/server/agents/dispatcher';
import { AgentModelConfigurationError, AgentModelRequestError } from '../lib/server/agents/model-client';
import { OPENROUTER_URL, OpenRouterModelClient, fromChatResponse, openRouterEnabled, toChatMessages } from '../lib/server/agents/openrouter-client';
import { recordMetrics } from '../lib/server/analytics/metrics';
import { latestReport } from '../lib/server/analytics/reports';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { claimNextTask, completeAgentTask, createGuestSession, createProject, createRun, readWorkspaceSnapshot, saveBrief } from '../lib/server/workspace/repository';

type Body = { model: string; messages: Array<Record<string, unknown>>; tools: Array<{ type: string; function: { name: string } }>; tool_choice: unknown; provider: unknown };

function fakeFetch(replies: unknown[], status = 200) {
  const requests: Array<{ url: string; headers: Record<string, string>; body: Body }> = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    requests.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) as Body });
    return new Response(JSON.stringify(replies.shift() ?? replies.at(-1)), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fetcher, requests };
}

const call = (id: string, name: string, input: unknown) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(input) } });
const reply = (toolCalls: unknown[], content: string | null = null) => ({ id: 'gen-1', model: 'anthropic/claude-opus-5-5', choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content, tool_calls: toolCalls } }], usage: { prompt_tokens: 120, completion_tokens: 30 } });

test('translates Anthropic-shaped turns to chat completions and back', () => {
  const messages = toChatMessages('Be careful.', [
    { role: 'user', content: 'Task context {"a":1}' },
    { role: 'assistant', content: [{ type: 'text', text: 'Reading metrics.' }, { type: 'tool_use', id: 'call_1', name: 'readMetrics', input: {} }, { type: 'tool_use', id: 'call_2', name: 'readCrm', input: { limit: 5 } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '{"registrations":3}' }, { type: 'tool_result', tool_use_id: 'call_2', content: 'not connected', is_error: true }] },
  ]);
  assert.deepEqual(messages, [
    { role: 'system', content: 'Be careful.' },
    { role: 'user', content: 'Task context {"a":1}' },
    { role: 'assistant', content: 'Reading metrics.', tool_calls: [
      { id: 'call_1', type: 'function', function: { name: 'readMetrics', arguments: '{}' } },
      { id: 'call_2', type: 'function', function: { name: 'readCrm', arguments: '{"limit":5}' } },
    ] },
    { role: 'tool', tool_call_id: 'call_1', content: '{"registrations":3}' },
    { role: 'tool', tool_call_id: 'call_2', content: 'Error: not connected' },
  ]);
  const back = fromChatResponse(reply([call('call_3', 'writeReport', { summary: 'x' }), { id: 'bad', type: 'function', function: { name: 'readMetrics', arguments: '{not json' } }], 'Writing.'), 'fallback');
  assert.equal(back.stop_reason, 'tool_use');
  assert.deepEqual(back.content, [
    { type: 'text', text: 'Writing.' },
    { type: 'tool_use', id: 'call_3', name: 'writeReport', input: { summary: 'x' } },
    { type: 'tool_use', id: 'bad', name: 'readMetrics', input: {} },
  ]);
  assert.deepEqual(back.usage, { input_tokens: 120, output_tokens: 30 });
  assert.equal(fromChatResponse({ choices: [{ finish_reason: 'length', message: { content: 'cut' } }] }, 'm').stop_reason, 'max_tokens');
  assert.equal(fromChatResponse({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }, 'm').usage, undefined, 'missing usage stays unknown, not 0');
  assert.equal(fromChatResponse({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }], usage: { prompt_tokens: 5 } }, 'm').usage, undefined, 'partial usage stays unknown');
  assert.throws(() => fromChatResponse({ choices: [{ finish_reason: 'length', message: { content: null, tool_calls: [{ id: 'x', type: 'function', function: { name: 'saveDraft', arguments: '{"title":"Bui' } }] } }] }, 'm'),
    (error: unknown) => error instanceof AgentModelRequestError && !error.retryable && /OPENROUTER_MAX_TOKENS/.test(error.message), 'a truncated tool call is an error, not an empty call');
});

test('sends a tool-calling request to OpenRouter without attribution headers', async () => {
  const { fetcher, requests } = fakeFetch([reply([call('c', 'completeTask', {})])]);
  const client = new OpenRouterModelClient({ apiKey: 'sk-or-test', model: 'anthropic/claude-opus-5-5', fetcher });
  await client.createMessage({ system: 'S', messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'completeTask', description: 'Finish.', input_schema: { type: 'object', properties: {} } }], toolChoice: { type: 'auto' } });
  const [request] = requests;
  assert.equal(request.url, OPENROUTER_URL);
  assert.equal(request.headers.authorization, 'Bearer sk-or-test');
  assert.deepEqual(Object.keys(request.headers).sort(), ['authorization', 'content-type'], 'no HTTP-Referer or X-Title leaves with the request');
  assert.equal(request.body.model, 'anthropic/claude-opus-5-5');
  assert.deepEqual(request.body.tools, [{ type: 'function', function: { name: 'completeTask', description: 'Finish.', parameters: { type: 'object', properties: {} } } }]);
  assert.equal(request.body.tool_choice, 'auto');
  assert.equal((request.body as unknown as { max_tokens: number }).max_tokens, 8_000, 'room for reasoning models to think and still answer');
  assert.deepEqual(request.body.provider, { require_parameters: true }, 'only providers that support tools are used');
});

test('reports errors, including ones OpenRouter returns inside an HTTP 200', async () => {
  const client = (replies: unknown[], status = 200) => new OpenRouterModelClient({ apiKey: 'sk-or-secret', model: 'openai/gpt-5', fetcher: fakeFetch(replies, status).fetcher });
  const send = (target: OpenRouterModelClient) => target.createMessage({ system: 'S', messages: [{ role: 'user', content: 'hi' }], tools: [] });
  await assert.rejects(send(client([{ error: { code: 429, message: 'Rate limited for sk-or-secret' } }], 429)), (error: unknown) =>
    error instanceof AgentModelRequestError && error.retryable && error.status === 429 && !error.message.includes('sk-or-secret') && error.message.includes('[redacted]'));
  await assert.rejects(send(client([{ error: { code: 402, message: 'Insufficient credits' } }], 402)), (error: unknown) => error instanceof AgentModelRequestError && !error.retryable);
  await assert.rejects(send(client([{ error: { code: 502, message: 'Provider down' } }])), (error: unknown) => error instanceof AgentModelRequestError && error.retryable && /Provider down/.test(error.message));
  await assert.rejects(send(client([{ choices: [{ finish_reason: 'error', error: { code: 502, message: 'stream broke' }, message: { content: 'par' } }] }])), /stream broke/);
});

test('is chosen by AGENT_MODEL_PROVIDER or by its key, and needs a model', () => {
  const saved = { provider: process.env.AGENT_MODEL_PROVIDER, key: process.env.OPENROUTER_API_KEY, model: process.env.OPENROUTER_MODEL };
  try {
    delete process.env.AGENT_MODEL_PROVIDER; delete process.env.OPENROUTER_API_KEY; delete process.env.OPENROUTER_MODEL;
    assert.equal(openRouterEnabled(), false);
    process.env.OPENROUTER_API_KEY = 'sk-or-x';
    assert.equal(openRouterEnabled(), true);
    process.env.AGENT_MODEL_PROVIDER = 'stub';
    assert.equal(openRouterEnabled(), false, 'an explicit provider wins');
    process.env.AGENT_MODEL_PROVIDER = 'openrouter';
    assert.throws(() => new OpenRouterModelClient(), AgentModelConfigurationError);
    process.env.OPENROUTER_MODEL = 'anthropic/claude-opus-5-5';
    assert.equal(new OpenRouterModelClient().model, 'anthropic/claude-opus-5-5');
  } finally {
    for (const [name, value] of [['AGENT_MODEL_PROVIDER', saved.provider], ['OPENROUTER_API_KEY', saved.key], ['OPENROUTER_MODEL', saved.model]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('runs a real agent task end to end through the OpenRouter format', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'openrouter-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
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
  createRun(workspaceId, { idempotencyKey: 'or-report', initialRole: 'analyst', objective: 'Write the post-event report for the builders dinner.', projectId: project.id });
  const lease = claimNextTask('worker-openrouter');
  assert.ok(lease && lease.assignedRole === 'analyst');

  const { fetcher, requests } = fakeFetch([
    reply([call('m1', 'readMetrics', {})], 'Reading the recorded numbers first.'),
    reply([call('r1', 'writeReport', { summary: 'Two people registered. Recorded spend was $900, so the cost was $450 per registration. Meetings are not recorded yet.', highlights: [], lessons: [] })]),
    reply([call('d1', 'completeTask', { summary: 'Report written.', findings: [], confidence: 'medium', blockers: [], nextRecommendedAction: 'none' })]),
  ]);
  const client = new OpenRouterModelClient({ apiKey: 'sk-or-test', model: 'anthropic/claude-opus-5-5', fetcher });
  await dispatchClaimedTask(lease, { repository: { completeAgentTask, failTask: () => undefined }, client, now: () => new Date('2026-12-01T12:00:00.000Z') });

  assert.equal(readWorkspaceSnapshot(workspaceId).tasks.find(task => task.id === lease.id)?.status, 'succeeded');
  assert.match(latestReport(workspaceId, project.id)!.summary, /\$450 per registration/);
  // The second request carries the first call and its result in chat completions form.
  const second = requests[1].body.messages;
  const assistant = second.find(message => message.role === 'assistant') as { tool_calls: Array<{ id: string; function: { name: string } }> };
  assert.equal(assistant.tool_calls[0].function.name, 'readMetrics');
  const result = second.find(message => message.role === 'tool') as { tool_call_id: string; content: string };
  assert.equal(result.tool_call_id, 'm1');
  assert.equal((JSON.parse(result.content) as { costPerRegistration: { value: number } }).costPerRegistration.value, 450);
  assert.ok(requests.every(request => request.body.tools.some(tool => tool.function.name === 'writeReport')), 'tools are sent on every turn');
});
