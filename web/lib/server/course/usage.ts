import { randomUUID } from 'node:crypto';
import { database as db } from '@growthx/storage';
import type { AgentModelClient, AnthropicResponse } from '../agents/model-client';

// One usage row per model call: tokens when the provider reported them, NULL
// ("unavailable") when it did not — never a made-up zero — plus latency, tool
// calls and any error. Evaluation totals count unavailable calls separately.

export interface UsageContext {
  workspaceId: string;
  projectId: string | null;
  runId: string | null;
  agent: string;
}

export interface UsageRecord {
  agent: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
  toolCalls: number;
  error: string | null;
}

const count = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null);

export function recordUsage(context: UsageContext, record: UsageRecord, at = new Date().toISOString()): void {
  db().prepare(`INSERT INTO model_usage(id, workspace_id, project_id, run_id, agent, model, input_tokens, output_tokens, latency_ms, tool_calls, error, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(`usage_${randomUUID()}`, context.workspaceId, context.projectId, context.runId, record.agent, record.model, record.inputTokens, record.outputTokens,
      Math.max(0, Math.round(record.latencyMs)), record.toolCalls, record.error, at);
}

/** Wrap a model client so every call is recorded, including failed ones. */
export function instrumented(client: AgentModelClient, context: UsageContext, clock: () => number = () => performance.now()): AgentModelClient {
  return {
    model: client.model,
    async createMessage(input) {
      const started = clock();
      try {
        const response: AnthropicResponse = await client.createMessage(input);
        recordUsage(context, {
          agent: context.agent, model: response.model || client.model,
          inputTokens: count(response.usage?.input_tokens), outputTokens: count(response.usage?.output_tokens),
          latencyMs: clock() - started, toolCalls: response.content.filter(block => block.type === 'tool_use').length, error: null,
        });
        return response;
      } catch (error) {
        recordUsage(context, {
          agent: context.agent, model: client.model, inputTokens: null, outputTokens: null, latencyMs: clock() - started, toolCalls: 0,
          error: error instanceof Error ? error.message.slice(0, 300) : 'Model call failed.',
        });
        throw error;
      }
    },
  };
}

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** Calls whose token counts the provider did not report; excluded from the sums above. */
  unavailableCalls: number;
  latencyMs: number;
  toolCalls: number;
  errors: number;
}

export function usageTotals(where: { runIds: string[] }): UsageTotals {
  const totals: UsageTotals = { calls: 0, inputTokens: 0, outputTokens: 0, unavailableCalls: 0, latencyMs: 0, toolCalls: 0, errors: 0 };
  if (!where.runIds.length) return totals;
  const rows = db().prepare(`SELECT * FROM model_usage WHERE run_id IN (${where.runIds.map(() => '?').join(',')})`).all(...where.runIds) as Array<Record<string, unknown>>;
  for (const row of rows) {
    totals.calls += 1;
    totals.latencyMs += Number(row.latency_ms);
    totals.toolCalls += Number(row.tool_calls);
    if (row.error != null) totals.errors += 1;
    if (row.input_tokens == null || row.output_tokens == null) totals.unavailableCalls += 1;
    else { totals.inputTokens += Number(row.input_tokens); totals.outputTokens += Number(row.output_tokens); }
  }
  return totals;
}
