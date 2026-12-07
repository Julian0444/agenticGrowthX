// Runs the proposal's evaluation: frozen cases x configurations x repetitions.
//
//   corepack pnpm eval                      # stub model: checks the mechanics only, costs nothing
//   corepack pnpm eval --runs 1 --cases 05-conflicting-comments
//   corepack pnpm eval --provider openrouter --allow-paid --max-calls 600
//   corepack pnpm eval --set stress ...      # the harder cases, reported separately
//
// A live provider spends credits, so it needs --allow-paid and a --max-calls
// cap; the run stops when the cap is reached. Stub results are never results
// about agent quality. Output goes to eval-results/<label>/ (git-ignored).
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentModelClient } from '../lib/server/agents/model-client';
import { OpenRouterModelClient } from '../lib/server/agents/openrouter-client';
import { DEFAULT_BUDGET } from '../lib/server/course/orchestrator';
import { briefForLabeling, CONFIGURATIONS, EVAL_CLOCK, loadCases, runOne, summaryMarkdown, verifyManifest, type RunMetrics } from '../lib/server/course/eval';
import { CourseStubClient } from '../lib/server/course/stub-client';

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}
const flag = (name: string) => process.argv.includes(`--${name}`);

class CallCap implements AgentModelClient {
  calls = 0;
  constructor(private readonly inner: AgentModelClient, private readonly max: number) {}
  get model() { return this.inner.model; }
  createMessage(input: Parameters<AgentModelClient['createMessage']>[0]) {
    if (++this.calls > this.max) throw new Error(`The --max-calls cap of ${this.max} model calls was reached; stopping.`);
    return this.inner.createMessage(input);
  }
}

async function main() {
  const provider = argument('provider') ?? 'stub';
  const runs = Number(argument('runs') ?? 3);
  if (!Number.isInteger(runs) || runs < 1 || runs > 10) throw new Error('--runs must be 1 to 10.');
  // The 8 frozen proposal cases, or the harder stress set added after the first results (reported separately).
  const set = argument('set') ?? 'proposal';
  if (set !== 'proposal' && set !== 'stress') throw new Error('--set must be proposal or stress.');
  const casesDirectory = join(process.cwd(), 'eval', set === 'stress' ? 'stress' : 'cases');
  verifyManifest(casesDirectory, join(process.cwd(), 'eval', set === 'stress' ? 'stress-manifest.json' : 'manifest.json'));
  const only = argument('cases')?.split(',').map(item => item.trim()).filter(Boolean);
  const cases = loadCases(casesDirectory).filter(item => !only || only.includes(item.id));
  if (!cases.length) throw new Error('No cases selected.');

  let client: AgentModelClient;
  if (provider === 'stub') client = new CourseStubClient();
  else if (provider === 'openrouter') {
    const max = Number(argument('max-calls'));
    if (!flag('allow-paid') || !Number.isInteger(max) || max < 1) throw new Error('A live provider spends credits: pass --allow-paid and --max-calls <n>.');
    client = new CallCap(new OpenRouterModelClient(), max);
  } else throw new Error(`Unknown provider ${provider}; use stub or openrouter.`);

  const label = argument('label') ?? `${provider}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const out = join(process.cwd(), 'eval-results', label);
  mkdirSync(join(out, 'briefs'), { recursive: true });

  const results: RunMetrics[] = [];
  const total = cases.length * CONFIGURATIONS.length * runs;
  // Interleave configurations within each repetition so drift in a live provider does not favor one configuration.
  for (let repetition = 1; repetition <= runs; repetition += 1) {
    for (const evalCase of cases) {
      for (const configuration of CONFIGURATIONS) {
        const result = await runOne(evalCase, configuration, repetition, { client });
        results.push(result);
        process.stdout.write(`[${results.length}/${total}] ${evalCase.id} · ${configuration} · run ${repetition}: ${result.status}${result.outputStatus ? ` (${result.outputStatus})` : ''}${result.failure ? ` — ${result.failure}` : ''}\n`);
      }
    }
  }

  // Blind the briefs for the two labelers: stable shuffled IDs, with the key kept separately.
  const order = results.map((result, index) => ({ index, sort: createHash('sha256').update(`${label}:${result.caseId}:${result.configuration}:${result.repetition}`).digest('hex') }))
    .sort((a, b) => a.sort.localeCompare(b.sort));
  const key: Record<string, { caseId: string; configuration: string; repetition: number }> = {};
  const labelRows = ['brief_id,case_id,labeler,corrections_needed,blocking_problems,notes'];
  order.forEach(({ index }, position) => {
    const id = `B${String(position + 1).padStart(3, '0')}`;
    const result = results[index];
    key[id] = { caseId: result.caseId, configuration: result.configuration, repetition: result.repetition };
    writeFileSync(join(out, 'briefs', `${id}.md`), briefForLabeling(cases.find(item => item.id === result.caseId)!, result.brief));
    for (const labeler of ['labeler_1', 'labeler_2']) labelRows.push(`${id},${result.caseId},${labeler},,,`);
  });

  const meta = {
    set, provider, model: client.model, runs: String(runs), cases: cases.map(item => item.id).join(', '), clock: EVAL_CLOCK,
    budget: `${DEFAULT_BUDGET.maxRounds} rounds, ${DEFAULT_BUDGET.maxToolCalls} tool calls per agent`,
    note: provider === 'stub' ? 'Stub model: checks the harness mechanics only. These numbers say nothing about agent quality.' : 'Live model run.',
  };
  writeFileSync(join(out, 'runs.jsonl'), results.map(result => JSON.stringify(result)).join('\n') + '\n');
  writeFileSync(join(out, 'summary.md'), summaryMarkdown(results, meta));
  writeFileSync(join(out, 'blind-key.json'), JSON.stringify(key, null, 2));
  writeFileSync(join(out, 'labels.csv'), labelRows.join('\n') + '\n');
  writeFileSync(join(out, 'meta.json'), JSON.stringify(meta, null, 2));
  process.stdout.write(`\nWrote ${out}\n`);
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
