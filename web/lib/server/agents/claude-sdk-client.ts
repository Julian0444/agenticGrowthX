import { tmpdir } from 'node:os';
import { AgentModelConfigurationError, AgentModelRequestError, type AnthropicResponse, type AnthropicTool } from './model-client';
import { zodShape } from './json-schema-zod';

// The Claude Agent SDK as an agent model provider. Unlike the Messages API
// clients, the SDK runs the tool loop itself, so the runtime hands it a
// driver: every tool call comes back through the runtime's own validation,
// budget and staged state, and completeTask must pass the final-result check.
// Nothing is committed until the runtime commits the task.
//
// The session is walled off the same way a sandboxed repair session would be:
// - tools: [] removes every built-in tool (files, shell, web); only the role's tools remain;
// - settingSources: [] and strictMcpConfig ignore any user, project or plugin settings and MCP servers;
// - persistSession: false keeps transcripts off disk;
// - the subprocess gets an allowlisted environment, so no provider credential
//   (OpenRouter, Exa, email, Luma, HubSpot) reaches it. ANTHROPIC_API_KEY is
//   withheld too unless CLAUDE_SDK_USE_API_KEY=true, so by default the SDK
//   uses the machine's Claude Code login.
//
// Anthropic does not allow third-party products to offer claude.ai login or
// its rate limits without approval: use the login for local development and an
// API key (CLAUDE_SDK_USE_API_KEY=true) for anything clients use.

/** Environment variables; plain objects work too, which keeps tests simple. */
export type Env = Record<string, string | undefined>;

export const SDK_SERVER = 'growthx';

export interface ToolOutcome { content: string; isError: boolean }

export interface DriveInput {
  system: string;
  prompt: string;
  tools: AnthropicTool[];
  maxTurns: number;
  /** Runs one role tool through the runtime's validation, budget and staged state. */
  execute(name: string, input: unknown): Promise<ToolOutcome>;
  /** Checks a completeTask input: null when accepted, otherwise the error to show the model. */
  finish(input: unknown): string | null;
}

export interface DriveResult { final: unknown; turns: number; costUsd: number | null }

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type SdkMessage = { type: string; subtype?: string; is_error?: boolean; result?: string; errors?: string[]; num_turns?: number; total_cost_usd?: number };
interface SdkQuery extends AsyncIterable<SdkMessage> { close?: () => void }

/** The slice of @anthropic-ai/claude-agent-sdk this client uses; tests inject a fake. */
export interface AgentSdkModule {
  tool(name: string, description: string, shape: Record<string, unknown>, handler: (args: Record<string, unknown>) => Promise<ToolResult>): unknown;
  createSdkMcpServer(options: { name: string; version?: string; tools?: unknown[] }): unknown;
  query(input: { prompt: string; options: Record<string, unknown> }): SdkQuery;
}

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';

/** Loaded at run time only, so neither the Next nor the Cloudflare bundle pulls in the SDK. */
async function loadInstalledSdk(): Promise<AgentSdkModule> {
  const specifier = SDK_PACKAGE;
  return await import(/* webpackIgnore: true */ /* @vite-ignore */ specifier) as AgentSdkModule;
}

const PASSED_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'TEMP', 'TMP',
  'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'CLAUDE_CONFIG_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

/** The SDK subprocess environment: what it needs to run and find the Claude login, and no provider credentials. */
export function sdkEnvironment(env: Env = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of PASSED_ENV) if (env[name]) out[name] = env[name]!;
  if (env.CLAUDE_SDK_USE_API_KEY?.trim() === 'true' && env.ANTHROPIC_API_KEY?.trim()) out.ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY.trim();
  return out;
}

const text = (value: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) });

/** Provider failures (login, limits, a broken install) carry an HTTP-like status so the runtime can fall back. */
function classify(detail: string, maxTurns: number): Error {
  const message = detail.replace(/\s+/g, ' ').trim().slice(0, 500) || 'The Claude Agent SDK session failed.';
  if (/error_max_turns|max[_ ]turns/i.test(message)) return new Error(`The role reached its limit of ${maxTurns} model turns without completing the task.`);
  if (/not logged in|\/login|invalid api key|authenticat|unauthori[sz]ed|\b401\b|oauth/i.test(message)) return new AgentModelRequestError(`Claude Agent SDK is not signed in: ${message}`, 401, false);
  if (/usage limit|rate limit|\b429\b|quota|overloaded|\b529\b/i.test(message)) return new AgentModelRequestError(`Claude Agent SDK is rate limited: ${message}`, 429, true);
  if (/ENOENT|spawn|executable|not found|cannot find/i.test(message)) return new AgentModelRequestError(`Claude Agent SDK could not start Claude Code: ${message}`, null, false);
  return new AgentModelRequestError(`Claude Agent SDK: ${message}`, 502, true);
}

export interface ClaudeSdkClientOptions {
  model?: string;
  /** Path to a Claude Code binary when the SDK's bundled one is missing (CLAUDE_CODE_EXECUTABLE). */
  executable?: string;
  loadSdk?: () => Promise<AgentSdkModule>;
  env?: Env;
  /** Wall-clock limit for one session (CLAUDE_SDK_TIMEOUT_MS, default 10 minutes). Past it the task can run on the next provider. */
  timeoutMs?: number;
}

export class ClaudeAgentSdkClient {
  readonly model: string;
  /** Marks this client as one that drives the whole task instead of answering one turn at a time. */
  readonly drivesTask = true as const;
  private readonly sdkModel?: string;
  private readonly executable?: string;
  private readonly loadSdk: () => Promise<AgentSdkModule>;
  private readonly env: Env;
  private readonly timeoutMs: number;

  constructor(options: ClaudeSdkClientOptions = {}) {
    this.env = options.env ?? process.env;
    const model = (options.model ?? this.env.CLAUDE_SDK_MODEL)?.trim() || undefined;
    if (model && !/^[A-Za-z0-9._:[\]-]{1,100}$/.test(model)) throw new AgentModelConfigurationError('CLAUDE_SDK_MODEL contains unsupported characters.');
    this.sdkModel = model;
    this.executable = (options.executable ?? this.env.CLAUDE_CODE_EXECUTABLE)?.trim() || undefined;
    this.loadSdk = options.loadSdk ?? loadInstalledSdk;
    const timeout = options.timeoutMs ?? Number(this.env.CLAUDE_SDK_TIMEOUT_MS);
    this.timeoutMs = Number.isFinite(timeout) && timeout >= 1_000 ? Math.min(timeout, 60 * 60_000) : 10 * 60_000;
    this.model = `claude-agent-sdk/${model ?? 'default'}`;
  }

  async createMessage(): Promise<AnthropicResponse> {
    throw new AgentModelConfigurationError('The Claude Agent SDK runs the whole task; the runtime calls drive() instead.');
  }

  async drive(input: DriveInput): Promise<DriveResult> {
    let sdk: AgentSdkModule;
    try { sdk = await this.loadSdk(); } catch (error) {
      throw new AgentModelRequestError(`The Claude Agent SDK is not installed (${error instanceof Error ? error.message.slice(0, 200) : 'import failed'}).`, null, false);
    }
    let final: unknown;
    let accepted = false;
    const tools = input.tools.map(spec => sdk.tool(spec.name, spec.description, zodShape(spec.input_schema), async args => {
      if (spec.name === 'completeTask') {
        if (accepted) return text('The task is already complete.');
        const problem = input.finish(args);
        if (problem) return text(problem, true);
        final = args;
        accepted = true;
        return text('Recorded. The task is complete: end your turn now without calling more tools.');
      }
      if (accepted) return text('The task is already complete; no more tools run.', true);
      const outcome = await input.execute(spec.name, args);
      return text(outcome.content, outcome.isError);
    }));
    const abortController = new AbortController();
    let session: SdkQuery;
    try {
      session = sdk.query({
        prompt: input.prompt,
        options: {
          systemPrompt: input.system,
          mcpServers: { [SDK_SERVER]: sdk.createSdkMcpServer({ name: SDK_SERVER, version: '1.0.0', tools }) },
          tools: [],
          allowedTools: input.tools.map(spec => `mcp__${SDK_SERVER}__${spec.name}`),
          canUseTool: async () => ({ behavior: 'deny', message: 'Only the task tools are available.' }),
          settingSources: [],
          strictMcpConfig: true,
          persistSession: false,
          maxTurns: input.maxTurns,
          env: sdkEnvironment(this.env),
          cwd: tmpdir(),
          abortController,
          ...(this.sdkModel ? { model: this.sdkModel } : {}),
          ...(this.executable ? { pathToClaudeCodeExecutable: this.executable } : {}),
        },
      });
    } catch (error) {
      throw classify(error instanceof Error ? error.message : String(error), input.maxTurns);
    }
    let turns = 0;
    let costUsd: number | null = null;
    let failure: string | null = null;
    let timedOut = false;
    const started = Date.now();
    // A stalled session must not hold up every task queued behind it.
    const timer = setTimeout(() => { timedOut = true; session.close?.(); abortController.abort(); }, this.timeoutMs);
    try {
      for await (const message of session) {
        if (message.type === 'assistant') turns += 1;
        if (message.type !== 'result') continue;
        turns = message.num_turns ?? turns;
        costUsd = typeof message.total_cost_usd === 'number' ? message.total_cost_usd : null;
        if (message.is_error || message.subtype !== 'success') failure = [message.subtype, ...(message.errors ?? []), message.result ?? ''].filter(Boolean).join(': ');
        break;
      }
    } catch (error) {
      // A finished task can still see the session error out as it is torn down.
      if (!accepted && !timedOut) throw classify(error instanceof Error ? error.message : String(error), input.maxTurns);
    } finally {
      clearTimeout(timer);
      session.close?.();
      abortController.abort();
      console.info(`Claude Agent SDK session: ${turns} turns, ${Math.round((Date.now() - started) / 1000)}s${timedOut ? ', timed out' : ''}${accepted ? '' : ', not completed'}.`);
    }
    if (accepted) return { final, turns, costUsd };
    if (timedOut) throw new AgentModelRequestError(`Claude Agent SDK session took longer than ${Math.round(this.timeoutMs / 60_000)} minutes.`, 408, true);
    if (failure) throw classify(failure, input.maxTurns);
    throw new Error('The model ended without calling completeTask; no agent result was persisted.');
  }
}

export function drivesTask(client: unknown): client is ClaudeAgentSdkClient {
  return Boolean(client && typeof client === 'object' && (client as { drivesTask?: unknown }).drivesTask === true && typeof (client as { drive?: unknown }).drive === 'function');
}
