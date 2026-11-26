import { chargeProject } from './budget';
import { checkSourceAccess } from './sources';

// Web search behind one interface. The provider is chosen by SEARCH_PROVIDER
// (brave | tavily | exa | stub); without one, search is unavailable rather
// than silently empty. Results are leads to verify, never facts: each carries
// whether its page may be fetched for verification, and results from blocked
// sources are dropped.
//
// The adapters follow each provider's documented request shape; re-check the
// current API docs before turning one on for real traffic.

export type SearchProviderName = 'brave' | 'tavily' | 'exa' | 'stub';

export interface SearchQuery {
  q: string;
  /** 1-20 results. */
  count: number;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  publishedAt: string | null;
}

export interface SearchProvider {
  readonly name: SearchProviderName;
  search(query: SearchQuery, signal: AbortSignal): Promise<SearchResult[]>;
}

export interface WebSearchResult extends SearchResult {
  /** May this page be fetched once to verify what the snippet claims? */
  verifiable: boolean;
  access: string;
}

export interface WebSearchResponse {
  provider: SearchProviderName;
  query: string;
  results: WebSearchResult[];
  /** How many results were dropped because their source is blocked. */
  droppedBlocked: number;
  searchedAt: string;
}

export class SearchUnavailable extends Error {
  readonly code = 'SEARCH_UNAVAILABLE';
}

const SEARCH_TIMEOUT_MS = 10_000;

async function json(response: Response, provider: string): Promise<unknown> {
  if (!response.ok) throw new Error(`${provider} search returned HTTP ${response.status}.`);
  return response.json();
}

const text = (value: unknown, max: number) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** Brave Search API: GET /res/v1/web/search with an X-Subscription-Token header. */
export class BraveSearchProvider implements SearchProvider {
  readonly name = 'brave';
  constructor(private readonly apiKey: string, private readonly fetcher: typeof fetch = fetch) {}
  async search(query: SearchQuery, signal: AbortSignal): Promise<SearchResult[]> {
    const url = new URL('https://api.search.brave.com/res/v1/web/search');
    url.searchParams.set('q', query.q);
    url.searchParams.set('count', String(query.count));
    const data = await json(await this.fetcher(url, { signal, headers: { accept: 'application/json', 'x-subscription-token': this.apiKey } }), 'Brave') as { web?: { results?: Array<Record<string, unknown>> } };
    return (data.web?.results ?? []).map(item => ({ title: text(item.title, 300), url: text(item.url, 1000), snippet: text(item.description, 600), publishedAt: text(item.page_age, 40) || null }));
  }
}

/** Tavily: POST /search with a bearer key. */
export class TavilySearchProvider implements SearchProvider {
  readonly name = 'tavily';
  constructor(private readonly apiKey: string, private readonly fetcher: typeof fetch = fetch) {}
  async search(query: SearchQuery, signal: AbortSignal): Promise<SearchResult[]> {
    const response = await this.fetcher('https://api.tavily.com/search', {
      method: 'POST', signal, headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ query: query.q, max_results: query.count, search_depth: 'basic' }),
    });
    const data = await json(response, 'Tavily') as { results?: Array<Record<string, unknown>> };
    return (data.results ?? []).map(item => ({ title: text(item.title, 300), url: text(item.url, 1000), snippet: text(item.content, 600), publishedAt: text(item.published_date, 40) || null }));
  }
}

/** Exa: POST /search with an x-api-key header. */
export class ExaSearchProvider implements SearchProvider {
  readonly name = 'exa';
  constructor(private readonly apiKey: string, private readonly fetcher: typeof fetch = fetch) {}
  async search(query: SearchQuery, signal: AbortSignal): Promise<SearchResult[]> {
    const response = await this.fetcher('https://api.exa.ai/search', {
      method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-api-key': this.apiKey },
      body: JSON.stringify({ query: query.q, numResults: query.count, contents: { highlights: true } }),
    });
    const data = await json(response, 'Exa') as { results?: Array<Record<string, unknown>> };
    return (data.results ?? []).map(item => ({
      title: text(item.title, 300), url: text(item.url, 1000),
      snippet: text(Array.isArray(item.highlights) ? item.highlights.join(' ') : item.text, 600), publishedAt: text(item.publishedDate, 40) || null,
    }));
  }
}

/** Fixed results for tests and local runs. It never reaches the network. */
export class StubSearchProvider implements SearchProvider {
  readonly name = 'stub';
  constructor(private readonly results: SearchResult[] = []) {}
  async search(query: SearchQuery): Promise<SearchResult[]> { return this.results.slice(0, query.count); }
}

/** The configured provider, or null when search is not set up. */
export function searchProviderFromEnv(env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch): SearchProvider | null {
  const name = env.SEARCH_PROVIDER?.trim().toLowerCase();
  if (!name) return null;
  const key = (variable: string) => {
    const value = env[variable]?.trim();
    if (!value) throw new SearchUnavailable(`SEARCH_PROVIDER=${name} needs ${variable}.`);
    return value;
  };
  switch (name) {
    case 'brave': return new BraveSearchProvider(key('BRAVE_SEARCH_API_KEY'), fetcher);
    case 'tavily': return new TavilySearchProvider(key('TAVILY_API_KEY'), fetcher);
    case 'exa': return new ExaSearchProvider(key('EXA_API_KEY'), fetcher);
    case 'stub': return new StubSearchProvider();
    default: throw new SearchUnavailable(`Unknown SEARCH_PROVIDER "${name}". Use brave, tavily, exa or stub.`);
  }
}

/**
 * Run one search for a project: validate, charge the project's search budget,
 * call the provider, then drop unusable results and label the rest.
 */
export async function webSearch(input: SearchQuery, options: {
  provider: SearchProvider | null;
  budget?: { workspaceId: string; projectId: string | null };
  now?: () => Date;
  timeoutMs?: number;
}): Promise<WebSearchResponse> {
  if (!options.provider) throw new SearchUnavailable('Web search is not configured. Set SEARCH_PROVIDER and its API key.');
  const q = typeof input.q === 'string' ? input.q.replace(/\s+/g, ' ').trim() : '';
  if (q.length < 3 || q.length > 300) throw new TypeError('A search query is 3-300 characters.');
  const count = Math.max(1, Math.min(20, Math.floor(Number(input.count) || 10)));
  chargeProject(options.budget, 'search');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? SEARCH_TIMEOUT_MS);
  let raw: SearchResult[];
  try { raw = await options.provider.search({ q, count }, controller.signal); }
  catch (error) { throw controller.signal.aborted ? new SearchUnavailable('The search provider did not answer in time.') : error; }
  finally { clearTimeout(timer); }

  const seen = new Set<string>();
  let droppedBlocked = 0;
  const results: WebSearchResult[] = [];
  for (const item of raw) {
    if (!item.url || seen.has(item.url) || !item.title) continue;
    seen.add(item.url);
    const access = checkSourceAccess(item.url, 'verify');
    if (!access.host) continue;
    if (access.source?.status === 'blocked') { droppedBlocked++; continue; }
    results.push({ ...item, verifiable: access.allowed, access: access.reason });
  }
  return { provider: options.provider.name, query: q, results: results.slice(0, count), droppedBlocked, searchedAt: (options.now ?? (() => new Date()))().toISOString() };
}
