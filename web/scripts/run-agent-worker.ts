import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { AgentModelConfigurationError, AnthropicModelClient, type AgentModelClient } from '../lib/server/agents/model-client';
import { brainbaseClientForClaim, runNextTask } from '../lib/server/pipeline/task-host';
import { StubModelClient, stubModelEnabled } from '../lib/server/agents/stub-model-client';
import { configuredProviders, defaultModelClient } from '../lib/server/agents/model-providers';
import { runAllDueSchedules } from '../lib/server/discovery/scheduler';
import { courseModeEnabled } from '../lib/server/course-mode';
import { claimNextRun, failRun, processRun } from '../lib/server/course/orchestrator';
import { CourseStubClient } from '../lib/server/course/stub-client';

function loadLocalEnvironment(): void {
  if (typeof process.loadEnvFile !== 'function') return;
  const locations = [
    resolve(process.cwd(), '.env.local'),
    resolve(process.cwd(), '.env'),
    resolve(process.cwd(), 'web', '.env.local'),
    resolve(process.cwd(), 'web', '.env'),
  ];
  for (const path of locations) {
    if (!existsSync(path)) continue;
    try { process.loadEnvFile(path); }
    catch {
      throw new Error(`Could not load server environment file ${path}. Check its syntax; secret values were not printed.`);
    }
  }
}

function integerEnv(name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) ? Math.max(minimum, Math.min(maximum, Math.floor(raw))) : fallback;
}

function parseMaxTasks(): number {
  const rawFlag = process.argv.find(argument => argument.startsWith('--max-tasks='))?.slice('--max-tasks='.length);
  const flag = rawFlag === undefined ? undefined : Number(rawFlag);
  const requested = flag ?? (process.argv.includes('--once') ? 1 : integerEnv('AGENT_WORKER_MAX_TASKS', 0, 0, 100_000));
  if (!Number.isFinite(requested) || requested < 0) throw new Error('--max-tasks must be a non-negative integer.');
  return Math.floor(requested);
}

const delay = (ms: number) => new Promise<void>(resolveDelay => setTimeout(resolveDelay, ms));

async function runWorker(fallback?: AgentModelClient): Promise<void> {
  const workerId = `agent-worker-${process.pid}-${randomUUID().slice(0, 8)}`;
  const maxTasks = parseMaxTasks();
  const once = process.argv.includes('--once');
  const pollMs = integerEnv('AGENT_WORKER_POLL_MS', 1_000, 250, 10_000);
  // Discovery sweeps and freshness checks; 0 turns them off. --once never runs them.
  const scheduleMs = once ? 0 : integerEnv('AGENT_SCHEDULE_POLL_MS', 15 * 60_000, 0, 24 * 60 * 60_000);
  let nextScheduleAt = 0;
  // The stub provider (AGENT_MODEL_PROVIDER=stub) takes precedence so tests never reach a live model;
  // The Claude Agent SDK or OpenRouter, when chosen, run in place of Brainbase.
  const brainbaseKey = stubModelEnabled() || configuredProviders().length ? undefined : process.env.BRAINBASE_API_KEY;
  let shouldStop = false;
  let processed = 0;
  process.once('SIGINT', () => { shouldStop = true; process.stderr.write('Stopping after the active agent task finishes.\n'); });
  process.once('SIGTERM', () => { shouldStop = true; process.stderr.write('Stopping after the active agent task finishes.\n'); });

  process.stdout.write(`Agent worker ready (provider ${brainbaseKey ? 'Brainbase' : fallback?.model ?? 'none'}, poll ${pollMs}ms, course mode ${courseModeEnabled() ? 'on: approved actions are simulated' : 'OFF: approved actions can reach real inboxes and calendars'}).\n`);
  while (!shouldStop && (!maxTasks || processed < maxTasks)) {
    if (scheduleMs && Date.now() >= nextScheduleAt) {
      nextScheduleAt = Date.now() + scheduleMs;
      for (const item of await runAllDueSchedules()) {
        if (item.error) process.stderr.write(`Schedules for workspace ${item.workspaceId} failed: ${item.error}
`);
        else if (item.result && (item.result.sweeps.length || item.result.checks.length)) {
          process.stdout.write(`Workspace ${item.workspaceId}: ${item.result.sweeps.length} discovery sweep(s) queued, ${item.result.checks.length} freshness check(s) run.
`);
        }
      }
    }
    const result = await runNextTask({
      workerId,
      leaseMs: 30 * 60_000,
      modelClient: claim => (brainbaseKey ? brainbaseClientForClaim(claim, { apiKey: brainbaseKey }) : fallback),
      onClaimed: claim => { process.stdout.write(`Claimed ${claim.assignedRole} task ${claim.id}.\n`); },
    });
    if (result.outcome === 'idle') {
      // The course flow's Workflow and Review agents run from their own queue when no pipeline task is waiting.
      const courseRun = claimNextRun(workerId);
      if (courseRun) {
        const courseClient = stubModelEnabled() ? new CourseStubClient() : fallback;
        const finished = courseClient
          ? await processRun(courseRun.workspaceId, courseRun.runId, { client: courseClient })
          : null;
        if (!finished) { failRun(courseRun.runId, 'No model provider is configured for the course agents (use stub, OpenRouter or Anthropic).'); process.stderr.write(`Workflow run ${courseRun.runId} failed: no model provider.\n`); }
        else process.stdout.write(`Workflow run ${finished.id} ${finished.status}: ${finished.detail ?? ''}\n`);
        processed += 1;
        continue;
      }
      if (once) break;
      await delay(pollMs);
      continue;
    }
    processed += 1;
    if (result.outcome === 'yielded') process.stdout.write(`Task ${result.claim.id} yielded; it will resume.\n`);
    else if (result.error) process.stderr.write(`Task ${result.claim.id} failed: ${result.error}\n`);
    else process.stdout.write(`Completed task ${result.claim.id}.\n`);
  }
  process.stdout.write(`Agent worker stopped after ${processed} task${processed === 1 ? '' : 's'}.\n`);
}

try {
  loadLocalEnvironment();
  // Fail before claiming work when the model configuration is incomplete.
  const client = stubModelEnabled() ? new StubModelClient() : configuredProviders().length ? defaultModelClient() : process.env.BRAINBASE_API_KEY ? undefined : new AnthropicModelClient();
  void runWorker(client).catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : 'Agent worker failed.'}\n`);
    process.exitCode = 1;
  });
} catch (error) {
  const message = error instanceof AgentModelConfigurationError ? error.message : (error instanceof Error ? error.message : 'Invalid agent worker configuration.');
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
