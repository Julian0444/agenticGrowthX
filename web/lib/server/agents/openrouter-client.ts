import {
  AgentModelConfigurationError,
  AgentModelRequestError,
  type AnthropicContentBlock,
  type AnthropicMessage,
  type AnthropicResponse,
  type AnthropicTool,
} from './model-client';

// OpenRouter as the agent model provider. The runtime speaks the Anthropic
// Messages shape, so this client translates each turn to OpenRouter's
// OpenAI-compatible chat completions API and the reply back. Any OpenRouter
// model that supports tool calling works; requests are only routed to
// providers that support every parameter sent (tools included).
//
// No attribution headers (HTTP-Referer, X-Title) are sent, so no project or
// workspace detail leaves with the request.

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

export interface OpenRouterClientOptions {
  apiKey?: string;
  model?: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  maxTokens?: number;
}

interface ChatToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

const DEFAULT_TIMEOUT_MS = 120_000;
// Reasoning models (Claude 5, GPT-5 and others) count their thinking against
// max_tokens on OpenRouter, so the cap is well above the direct Anthropic one.
// Only tokens actually generated are billed. OPENROUTER_MAX_TOKENS overrides it.
const DEFAULT_MAX_TOKENS = 8_000;
const MAX_MAX_TOKENS = 32_000;

function bounded(value: number | undefined, fallback: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1_000, Math.min(max, Math.floor(value as number)));
}

function text(block: unknown): string {
  if (typeof block === 'string') return block;
  if (Array.isArray(block)) return block.map(text).filter(Boolean).join('\n');
  if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') return (block as { text: string }).text;
  return block == null ? '' : JSON.stringify(block);
}

/** Anthropic-shaped turns to chat completions messages. Tool results follow the assistant turn that called them. */
export function toChatMessages(system: string, messages: AnthropicMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [{ role: 'system', content: system }];
  for (const message of messages) {
    if (typeof message.content === 'string') {
      out.push(message.role === 'user' ? { role: 'user', content: message.content } : { role: 'assistant', content: message.content });
      continue;
    }
    const blocks = message.content as AnthropicContentBlock[];
    if (message.role === 'assistant') {
      const said = blocks.filter(block => block.type === 'text').map(block => String((block as { text: unknown }).text ?? '')).join('\n').trim();
      const calls = blocks.filter(block => block.type === 'tool_use').map(block => {
        const call = block as { id: string; name: string; input: unknown };
        return { id: call.id, type: 'function' as const, function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) } };
      });
      out.push({ role: 'assistant', content: said || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    const results = blocks.filter(block => block.type === 'tool_result') as unknown as Array<{ tool_use_id: string; content?: unknown; is_error?: boolean }>;
    for (const result of results) {
      const body = text(result.content);
      out.push({ role: 'tool', tool_call_id: result.tool_use_id, content: result.is_error ? `Error: ${body}` : body });
    }
    const said = blocks.filter(block => block.type === 'text').map(block => String((block as { text: unknown }).text ?? '')).join('\n').trim();
    if (said) out.push({ role: 'user', content: said });
  }
  return out;
}

export function toChatTools(tools: AnthropicTool[]) {
  return tools.map(tool => ({ type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: tool.input_schema } }));
}

const STOP_REASONS: Record<string, string> = { tool_calls: 'tool_use', stop: 'end_turn', length: 'max_tokens', content_filter: 'refusal' };

function retryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

function providerError(value: unknown): { message: string; code: number | null } | null {
  if (!value || typeof value !== 'object') return null;
  const error = (value as { error?: { message?: unknown; code?: unknown } }).error;
  if (!error || typeof error !== 'object') return null;
  return { message: typeof error.message === 'string' ? error.message.slice(0, 500) : 'OpenRouter returned an error.', code: typeof error.code === 'number' ? error.code : null };
}

/** A chat completions response back to the Anthropic shape the runtime reads. */
export function fromChatResponse(payload: unknown, model: string): AnthropicResponse {
  const root = payload as { id?: unknown; model?: unknown; choices?: unknown; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } };
  const choice = Array.isArray(root?.choices) ? root.choices[0] as { message?: { content?: unknown; tool_calls?: unknown }; finish_reason?: unknown; error?: unknown } | undefined : undefined;
  if (!choice?.message) throw new AgentModelRequestError('OpenRouter returned a response without a message.', 200, true);
  const content: AnthropicContentBlock[] = [];
  const said = typeof choice.message.content === 'string' ? choice.message.content.trim() : '';
  if (said) content.push({ type: 'text', text: said });
  for (const call of Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls as ChatToolCall[] : []) {
    let input: unknown = {};
    try { input = JSON.parse(call.function?.arguments || '{}'); } catch { input = {}; }
    content.push({ type: 'tool_use', id: String(call.id), name: String(call.function?.name ?? ''), input });
  }
  const finish = typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
  // A reply cut off at the output limit carries a partial tool call; running it with
  // empty input would only make the model repeat the same oversized answer.
  if (finish === 'length' && Array.isArray(choice.message.tool_calls) && choice.message.tool_calls.length) {
    throw new AgentModelRequestError('OpenRouter stopped the reply at the output limit before the tool call was complete. Raise OPENROUTER_MAX_TOKENS.', 200, false);
  }
  const hasCalls = content.some(block => block.type === 'tool_use');
  return {
    id: typeof root.id === 'string' ? root.id : 'openrouter', type: 'message', role: 'assistant',
    model: typeof root.model === 'string' ? root.model : model, content,
    stop_reason: hasCalls ? 'tool_use' : finish ? (STOP_REASONS[finish] ?? finish) : null,
    // Missing usage stays missing: reporting it as 0 tokens would understate cost.
    ...(Number.isFinite(Number(root.usage?.prompt_tokens)) && Number.isFinite(Number(root.usage?.completion_tokens)) && root.usage?.prompt_tokens != null && root.usage?.completion_tokens != null
      ? { usage: { input_tokens: Number(root.usage.prompt_tokens), output_tokens: Number(root.usage.completion_tokens) } }
      : {}),
  };
}

export class OpenRouterModelClient {
  readonly model: string;
  private readonly apiKey: string;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxTokens: number;

  constructor(options: OpenRouterClientOptions = {}) {
    const apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY;
    const model = options.model ?? process.env.OPENROUTER_MODEL;
    if (!apiKey?.trim()) throw new AgentModelConfigurationError('OPENROUTER_API_KEY is required to run agent tasks through OpenRouter.');
    if (!model?.trim()) throw new AgentModelConfigurationError('OPENROUTER_MODEL must name an OpenRouter model that supports tool calling, for example anthropic/claude-opus-5-5.');
    if (!/^[A-Za-z0-9._:/-]{1,150}$/.test(model.trim())) throw new AgentModelConfigurationError('OPENROUTER_MODEL contains unsupported characters.');
    this.apiKey = apiKey.trim();
    this.model = model.trim();
    this.fetcher = options.fetcher ?? fetch;
    this.timeoutMs = bounded(options.timeoutMs, DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
    this.maxTokens = bounded(options.maxTokens ?? (Number(process.env.OPENROUTER_MAX_TOKENS) || undefined), DEFAULT_MAX_TOKENS, MAX_MAX_TOKENS);
  }

  async createMessage(input: {
    system: string;
    messages: AnthropicMessage[];
    tools: AnthropicTool[];
    toolChoice?: { type: 'auto' | 'any' } | { type: 'tool'; name: string };
  }): Promise<AnthropicResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const redact = (message: string) => message.replaceAll(this.apiKey, '[redacted]');
    try {
      // 'any' has no documented equivalent; the runtime's prompt already requires a tool call.
      const toolChoice = input.toolChoice?.type === 'tool' ? { type: 'function', function: { name: input.toolChoice.name } } : 'auto';
      const response = await this.fetcher(OPENROUTER_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          model: this.model,
          max_tokens: this.maxTokens,
          messages: toChatMessages(input.system.slice(0, 18_000), input.messages),
          tools: toChatTools(input.tools),
          tool_choice: toolChoice,
          provider: { require_parameters: true },
        }),
        signal: controller.signal,
      });
      const raw = await response.text();
      let payload: unknown;
      try { payload = JSON.parse(raw); } catch {
        throw new AgentModelRequestError('OpenRouter returned a non-JSON response.', response.status, response.status >= 500);
      }
      const failure = providerError(payload);
      if (!response.ok || failure) {
        // OpenRouter can report a failure inside an HTTP 200 body.
        const status = response.ok ? (failure?.code ?? 502) : response.status;
        throw new AgentModelRequestError(`OpenRouter ${status}: ${redact(failure?.message ?? 'request failed.')}`, status, retryableStatus(status));
      }
      const choice = Array.isArray((payload as { choices?: unknown }).choices) ? (payload as { choices: Array<{ finish_reason?: unknown; error?: unknown }> }).choices[0] : undefined;
      if (choice?.finish_reason === 'error') {
        const detail = providerError({ error: choice.error });
        throw new AgentModelRequestError(`OpenRouter: ${redact(detail?.message ?? 'the model failed while answering.')}`, detail?.code ?? 502, true);
      }
      return fromChatResponse(payload, this.model);
    } catch (error) {
      if (error instanceof AgentModelRequestError || error instanceof AgentModelConfigurationError) throw error;
      if (error instanceof Error && error.name === 'AbortError') throw new AgentModelRequestError('OpenRouter request timed out.', null, true);
      throw new AgentModelRequestError(error instanceof Error ? redact(error.message).slice(0, 400) : 'OpenRouter request failed.', null, true);
    } finally {
      clearTimeout(timeout);
    }
  }
}

/** OpenRouter is used when AGENT_MODEL_PROVIDER=openrouter, or when its key is set and no explicit provider is named. */
export function openRouterEnabled(): boolean {
  const provider = process.env.AGENT_MODEL_PROVIDER?.trim();
  if (provider) return provider === 'openrouter';
  return Boolean(process.env.OPENROUTER_API_KEY?.trim());
}
