import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentModelRequestError, type AgentModelClient, type AnthropicResponse } from '../lib/server/agents/model-client';
import { runAgentLoop, tool, type LoopRetry } from '../lib/server/course/agent-loop';

const finish: AnthropicResponse = {
  id: 'msg', type: 'message', role: 'assistant', model: 'fake', stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id: 'call-1', name: 'finish', input: { ok: true } }],
};

function flaky(failures: Error[]): AgentModelClient & { calls: number } {
  const client = {
    model: 'fake',
    calls: 0,
    async createMessage() {
      client.calls += 1;
      const failure = failures.shift();
      if (failure) throw failure;
      return finish;
    },
  };
  return client;
}

function loop(client: AgentModelClient, retry: LoopRetry) {
  return runAgentLoop({
    client,
    system: 'test',
    task: 'finish',
    data: {},
    tools: [{ spec: tool('finish', 'Finish.', { ok: { type: 'boolean' } }, ['ok']), handle: () => ({ ok: true }) }],
    finishTool: 'finish',
    budget: { maxRounds: 3, maxToolCalls: 3 },
    retry,
  });
}

test('the course agent loop retries a dropped connection and carries on', async () => {
  const waits: number[] = [];
  const client = flaky([new AgentModelRequestError('fetch failed', null, true), new AgentModelRequestError('OpenRouter 503: busy', 503, true)]);
  const result = await loop(client, { attempts: 3, delaysMs: [10, 40], sleep: async ms => { waits.push(ms); } });
  assert.equal(result.stopReason, 'finished');
  assert.equal(client.calls, 3);
  assert.deepEqual(waits, [10, 40]);
});

test('the course agent loop gives up after the last attempt', async () => {
  const client = flaky([1, 2, 3].map(() => new AgentModelRequestError('fetch failed', null, true)));
  await assert.rejects(loop(client, { attempts: 3, delaysMs: [0], sleep: async () => undefined }), /fetch failed/);
  assert.equal(client.calls, 3);
});

test('the course agent loop does not retry errors that will not go away', async () => {
  const client = flaky([new AgentModelRequestError('OpenRouter 401: bad key', 401, false)]);
  await assert.rejects(loop(client, { attempts: 3, delaysMs: [0], sleep: async () => undefined }), /401/);
  assert.equal(client.calls, 1);
  const plain = flaky([new Error('bug')]);
  await assert.rejects(loop(plain, { attempts: 3, delaysMs: [0], sleep: async () => undefined }), /bug/);
  assert.equal(plain.calls, 1);
});
