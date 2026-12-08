import { ClaudeAgentSdkClient } from './claude-sdk-client';
import { AgentModelConfigurationError, AgentModelRequestError, AnthropicModelClient, type AgentModelClient, type AnthropicMessage, type AnthropicResponse, type AnthropicTool } from './model-client';
import { OpenRouterModelClient } from './openrouter-client';

// Which agent model provider runs a task. AGENT_MODEL_PROVIDER:
//   claude-agent-sdk  the Claude Agent SDK (Claude Code login, or an API key)
//   anthropic         the Anthropic Messages API for both project and course agents
//   openrouter        OpenRouter
//   auto              the Claude Agent SDK first, then OpenRouter (and the direct
//                     Anthropic API, when configured) if it fails at the provider level
//   stub              the deterministic test model (handled by the worker)
// Unset keeps the earlier behavior: OpenRouter when its key is set, otherwise the
// direct Anthropic API or Brainbase.

type Env = Record<string, string | undefined>;

export type ProviderName = 'claude-agent-sdk' | 'openrouter' | 'anthropic';

const openRouterReady = (env: Env) => Boolean(env.OPENROUTER_API_KEY?.trim() && env.OPENROUTER_MODEL?.trim());
const anthropicReady = (env: Env) => Boolean(env.ANTHROPIC_API_KEY?.trim() && env.ANTHROPIC_MODEL?.trim() && env.ANTHROPIC_WORKSPACE_ID?.trim());

/** The providers to try, in order. Empty means none of these is selected. */
export function configuredProviders(env: Env = process.env): ProviderName[] {
  const provider = env.AGENT_MODEL_PROVIDER?.trim();
  if (provider === 'anthropic' || provider === 'claude-agent-sdk' || provider === 'openrouter') return [provider];
  if (provider === 'auto') return ['claude-agent-sdk', ...(openRouterReady(env) ? ['openrouter' as const] : []), ...(anthropicReady(env) ? ['anthropic' as const] : [])];
  if (!provider && env.OPENROUTER_API_KEY?.trim()) return ['openrouter'];
  return [];
}

/** The provider shown in the workspace, and whether it is ready to run tasks. */
export function providerStatus(env: Env = process.env): { provider: 'auto' | ProviderName; configured: boolean } | null {
  const names = configuredProviders(env);
  if (!names.length) return null;
  if (env.AGENT_MODEL_PROVIDER?.trim() === 'auto') return { provider: 'auto', configured: true };
  if (names[0] === 'anthropic') return { provider: 'anthropic', configured: anthropicReady(env) };
  return { provider: names[0], configured: names[0] === 'openrouter' ? openRouterReady(env) : true };
}

/** A task tries each client in order; the runtime moves on only after a provider-level failure. */
export class ModelChain {
  readonly model: string;
  constructor(readonly clients: AgentModelClient[]) {
    if (!clients.length) throw new AgentModelConfigurationError('No agent model provider could be configured.');
    this.model = clients.map(client => client.model).join(' -> ');
  }
  createMessage(input: { system: string; messages: AnthropicMessage[]; tools: AnthropicTool[]; toolChoice?: { type: 'auto' | 'any' } | { type: 'tool'; name: string } }): Promise<AnthropicResponse> {
    return this.clients[0].createMessage(input);
  }
}

export function isModelChain(client: unknown): client is ModelChain {
  return client instanceof ModelChain;
}

function build(name: ProviderName, env: Env): AgentModelClient {
  if (name === 'claude-agent-sdk') return new ClaudeAgentSdkClient({ env });
  if (name === 'openrouter') return new OpenRouterModelClient({ apiKey: env.OPENROUTER_API_KEY, model: env.OPENROUTER_MODEL, maxTokens: Number(env.OPENROUTER_MAX_TOKENS) || undefined });
  return new AnthropicModelClient({
    apiKey: env.ANTHROPIC_API_KEY ?? '',
    model: env.ANTHROPIC_MODEL ?? '',
    workspaceId: env.ANTHROPIC_WORKSPACE_ID ?? '',
  });
}

/** The default client for a task: one provider, a fallback chain, or the direct Anthropic API. */
export function defaultModelClient(env: Env = process.env): AgentModelClient {
  const names = configuredProviders(env);
  if (!names.length) return new AnthropicModelClient();
  if (names.length === 1) return build(names[0], env);
  const clients: AgentModelClient[] = [];
  let lastError: unknown;
  for (const name of names) {
    try { clients.push(build(name, env)); } catch (error) { lastError = error; }
  }
  if (!clients.length) throw lastError;
  return clients.length === 1 ? clients[0] : new ModelChain(clients);
}

/**
 * Failures that say nothing about the task itself: missing configuration, no login,
 * no credits, rate limits, timeouts, provider outages. Task failures (a bad final
 * result, the round limit) are not retried on another provider.
 */
export function isProviderFailure(error: unknown): boolean {
  if (error instanceof AgentModelConfigurationError) return true;
  if (!(error instanceof AgentModelRequestError)) return false;
  const status = error.status;
  return status === null || [401, 402, 403, 408, 429].includes(status) || status >= 500;
}

// A provider that just failed is skipped for a while, so every task does not wait on it.
const PROVIDER_COOLDOWN_MS = 10 * 60_000;
const downUntil = new Map<string, number>();

export function markProviderDown(model: string, now = Date.now()): void { downUntil.set(model, now + PROVIDER_COOLDOWN_MS); }
export function providerDown(model: string, now = Date.now()): boolean { return (downUntil.get(model) ?? 0) > now; }
export function resetProviderHealth(): void { downUntil.clear(); }
