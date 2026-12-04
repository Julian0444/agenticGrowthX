import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase } from '@growthx/storage';
import { DEFAULT_TOOL_BUDGETS, ToolBudgetExhausted, consumeToolBudget, readToolUsage, setToolBudget } from '../lib/server/discovery/budget';
import { UnsafeFetchError, isPublicAddress, safeFetchPage, safeUrl, type Resolver } from '../lib/server/discovery/fetch';
import { CloudflareRenderProvider, StubRenderProvider, renderPage } from '../lib/server/discovery/render-client';
import { BraveSearchProvider, ExaSearchProvider, SearchUnavailable, StubSearchProvider, TavilySearchProvider, searchProviderFromEnv, webSearch } from '../lib/server/discovery/search-client';
import { SourceRefused } from '../lib/server/discovery/sources';
import { SPONSOR_PLAYBOOK, ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { WorkspaceNotFound, createGuestSession, createProject } from '../lib/server/workspace/repository';

// --- Helpers -----------------------------------------------------------------

const publicDns: Resolver = async () => [{ address: '93.184.216.34' }];
const dnsFor = (map: Record<string, string[]>): Resolver => async host => (map[host] ?? ['93.184.216.34']).map(address => ({ address }));

function html(body: string, init: ResponseInit & { type?: string } = {}) {
  return new Response(body, { status: init.status ?? 200, headers: { 'content-type': init.type ?? 'text/html; charset=utf-8', ...(init.headers as Record<string, string> | undefined) } });
}

/** A fetcher that records every URL it was asked for. */
function recordingFetcher(handler: (url: URL) => Response | Promise<Response>) {
  const calls: string[] = [];
  const fetcher = (async (input: URL | RequestInfo) => { const url = new URL(String(input)); calls.push(url.href); return handler(url); }) as typeof fetch;
  return { fetcher, calls };
}

const neverCalled = recordingFetcher(() => { throw new Error('the network must not be reached'); });

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'safe-fetch-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const workspaceId = createGuestSession().workspaceId;
  const project = createProject(workspaceId, { playbookId: SPONSOR_PLAYBOOK.id, goal: 'Sponsor AI infra events', budget: { amount: 15000, currency: 'USD' } });
  return { workspaceId, projectId: project.id };
}

// --- SSRF: URL, address and redirect rules -------------------------------------

test('only HTTPS host names on the default port, without credentials, are fetchable', async (t) => {
  setup(t);
  for (const url of ['http://example.org/', 'https://user:pw@example.org/', 'https://127.0.0.1/', 'https://[::1]/', 'https://169.254.169.254/latest/meta-data', 'https://example.org:8443/', 'file:///etc/passwd', 'not a url']) {
    assert.equal(safeUrl(url), null, url);
    await assert.rejects(safeFetchPage(url, { purpose: 'verify', fetcher: neverCalled.fetcher, resolve: publicDns }), UnsafeFetchError, url);
  }
  assert.equal(neverCalled.calls.length, 0);
});

test('a host resolving to any private, loopback, link-local or mapped address is refused before a request', async (t) => {
  setup(t);
  for (const addresses of [['127.0.0.1'], ['10.0.0.5'], ['169.254.169.254'], ['192.168.1.10'], ['172.20.0.1'], ['100.64.0.1'], ['::1'], ['::ffff:127.0.0.1'], ['fc00::1'], ['fe80::1'], ['93.184.216.34', '10.0.0.5'], []]) {
    await assert.rejects(safeFetchPage('https://rebind.example.org/', { purpose: 'verify', fetcher: neverCalled.fetcher, resolve: async () => addresses.map(address => ({ address })) }),
      /does not resolve only to public addresses/, addresses.join(','));
  }
  assert.equal(neverCalled.calls.length, 0);
  assert.deepEqual(['8.8.8.8', '93.184.216.34', '2606:4700::1111'].map(isPublicAddress), [true, true, true]);
  assert.deepEqual(['0.0.0.0', '224.0.0.1', '198.18.0.1', '203.0.113.9', '2001:db8::1', 'not-an-ip'].map(isPublicAddress), [false, false, false, false, false, false]);
});

test('redirects must stay on the same host over HTTPS, at most once, and are re-checked', async (t) => {
  setup(t);
  const redirect = (location: string) => recordingFetcher(url => url.pathname === '/start' ? new Response(null, { status: 302, headers: { location } }) : html('<p>Final</p>'));
  for (const [location, pattern] of [
    ['https://evil.example.net/steal', /Cross-host/], ['http://conf.example.org/final', /Cross-host/], ['https://conf.example.org:8443/final', /Cross-host/], ['https://user@conf.example.org/final', /Cross-host/],
  ] as const) {
    const { fetcher, calls } = redirect(location);
    await assert.rejects(safeFetchPage('https://conf.example.org/start', { purpose: 'verify', fetcher, resolve: publicDns }), pattern, location);
    assert.deepEqual(calls, ['https://conf.example.org/start'], 'the redirect target is never requested');
  }
  // Same host, but DNS now points somewhere private: refused before the second request.
  let lookups = 0;
  const rebinding: Resolver = async () => (++lookups === 1 ? [{ address: '93.184.216.34' }] : [{ address: '127.0.0.1' }]);
  const rebound = redirect('/final');
  await assert.rejects(safeFetchPage('https://conf.example.org/start', { purpose: 'verify', fetcher: rebound.fetcher, resolve: rebinding }), /public addresses/);
  assert.equal(rebound.calls.length, 1);
  const twice = recordingFetcher(url => new Response(null, { status: 301, headers: { location: url.pathname === '/a' ? '/b' : '/c' } }));
  await assert.rejects(safeFetchPage('https://conf.example.org/a', { purpose: 'verify', fetcher: twice.fetcher, resolve: publicDns }), /too many times/);
  const bare = recordingFetcher(() => new Response(null, { status: 302 }));
  await assert.rejects(safeFetchPage('https://conf.example.org/a', { purpose: 'verify', fetcher: bare.fetcher, resolve: publicDns }), /without a location/);
  const ok = redirect('/final');
  assert.equal((await safeFetchPage('https://conf.example.org/start', { purpose: 'verify', fetcher: ok.fetcher, resolve: publicDns })).url, 'https://conf.example.org/final');
});

test('responses are limited by status, type, size and time, and reduced to text', async (t) => {
  setup(t);
  const get = (response: () => Response, timeoutMs?: number) => safeFetchPage('https://conf.example.org/', { purpose: 'verify', fetcher: recordingFetcher(response).fetcher, resolve: publicDns, timeoutMs });
  await assert.rejects(get(() => html('missing', { status: 404 })), /HTTP 404/);
  await assert.rejects(get(() => html('{"a":1}', { type: 'application/json' })), /not HTML or plain text/);
  await assert.rejects(get(() => html('x', { headers: { 'content-length': String(10 * 1024 * 1024) } })), /larger than the allowed limit/);
  await assert.rejects(get(() => html('a'.repeat(2 * 1024 * 1024 + 1))), /larger than the allowed limit/);
  // A typical modern page (a few hundred KB of inline styles and scripts) is read, then reduced to capped text.
  const heavy = await get(() => html(`<style>${'a{}'.repeat(80_000)}</style><p>Sponsor contact: sponsors@example.org</p>`));
  assert.match(heavy.text, /sponsors@example\.org/);
  await assert.rejects(get(() => html('<script>only()</script>')), /no readable text/);
  const slow = (async (_input: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as typeof fetch;
  await assert.rejects(safeFetchPage('https://conf.example.org/', { purpose: 'verify', fetcher: slow, resolve: publicDns, timeoutMs: 20 }), /did not answer in time/);
  const page = await get(() => html('<html><head><style>.x{}</style><script>ignore()</script></head><body><h1>AI Infra Summit</h1><p>Feb 10&nbsp;&amp; 11</p></body></html>'));
  assert.equal(page.text, 'AI Infra Summit Feb 10 & 11');
  assert.equal(page.status, 200);
});

test('the source registry is checked before any network or DNS call', async (t) => {
  setup(t);
  let resolved = 0;
  const resolve: Resolver = async host => { resolved++; return publicDns(host); };
  await assert.rejects(safeFetchPage('https://partiful.com/e/abc', { purpose: 'verify', fetcher: neverCalled.fetcher, resolve }), SourceRefused);
  await assert.rejects(safeFetchPage('https://www.eventbrite.com/e/123', { purpose: 'verify', fetcher: neverCalled.fetcher, resolve }), SourceRefused);
  await assert.rejects(safeFetchPage('https://conf.example.org/', { purpose: 'crawl', fetcher: neverCalled.fetcher, resolve }), /cannot be crawled/);
  assert.equal(resolved, 0);
  assert.equal(neverCalled.calls.length, 0);
});

test('Catalog Scout fetches through the shared module, not its own copy', () => {
  const runtime = readFileSync(join(process.cwd(), 'lib', 'server', 'agents', 'runtime.ts'), 'utf8');
  assert.match(runtime, /import \{ safeFetchPage(?:,[^}]*)? } from '\.\.\/discovery\/fetch';/);
  assert.doesNotMatch(runtime, /function (safeUrl|isPublicAddress|assertPublicHost|readLimited)\b|from '@growthx\/dns'/);
});

// --- Budgets ---------------------------------------------------------------

test('a project tool budget is exhausted exactly at its limit, and refusals do not count', async (t) => {
  const { workspaceId, projectId } = setup(t);
  setToolBudget(workspaceId, projectId, 'fetch', 2);
  const { fetcher, calls } = recordingFetcher(() => html('<p>Event page</p>'));
  const budget = { workspaceId, projectId };
  await assert.rejects(safeFetchPage('https://partiful.com/e/abc', { purpose: 'verify', fetcher, resolve: publicDns, budget }), SourceRefused);
  await assert.rejects(safeFetchPage('https://rebind.example.org/', { purpose: 'verify', fetcher, resolve: async () => [{ address: '10.0.0.1' }], budget }), /public addresses/);
  assert.equal(readToolUsage(workspaceId, projectId).find(item => item.tool === 'fetch')?.used, 0, 'refused requests are free');
  await safeFetchPage('https://conf.example.org/1', { purpose: 'verify', fetcher, resolve: publicDns, budget });
  await safeFetchPage('https://conf.example.org/2', { purpose: 'verify', fetcher, resolve: publicDns, budget });
  await assert.rejects(safeFetchPage('https://conf.example.org/3', { purpose: 'verify', fetcher, resolve: publicDns, budget }), (error: unknown) => {
    assert.ok(error instanceof ToolBudgetExhausted);
    assert.deepEqual(error.usage, { tool: 'fetch', used: 2, limit: 2, remaining: 0 });
    assert.match(error.message, /used its 2 fetch calls/);
    return true;
  });
  assert.equal(calls.length, 2, 'the exhausted call never reaches the network');
  assert.deepEqual(readToolUsage(workspaceId, projectId).map(item => [item.tool, item.used, item.limit]), [['search', 0, DEFAULT_TOOL_BUDGETS.search], ['fetch', 2, 2], ['render', 0, DEFAULT_TOOL_BUDGETS.render]]);
  setToolBudget(workspaceId, projectId, 'fetch', 3);
  await safeFetchPage('https://conf.example.org/3', { purpose: 'verify', fetcher, resolve: publicDns, budget });
});

test('budgets belong to one project in one workspace', (t) => {
  const { workspaceId, projectId } = setup(t);
  const other = createGuestSession().workspaceId;
  assert.throws(() => consumeToolBudget(other, projectId, 'search'), WorkspaceNotFound);
  assert.throws(() => setToolBudget(workspaceId, projectId, 'search', -1), /whole number/);
  assert.throws(() => consumeToolBudget(workspaceId, projectId, 'email' as never), /Unknown tool/);
  setToolBudget(workspaceId, projectId, 'render', 0);
  assert.throws(() => consumeToolBudget(workspaceId, projectId, 'render'), ToolBudgetExhausted);
});

// --- Search ------------------------------------------------------------------

test('web search charges the project, drops blocked sources and labels what can be verified', async (t) => {
  const { workspaceId, projectId } = setup(t);
  const provider = new StubSearchProvider([
    { title: 'AI Infra Summit 2027', url: 'https://aiinfra.example.org/2027', snippet: 'Feb 10-11, San Francisco', publishedAt: null },
    { title: 'AI Infra Summit 2027', url: 'https://aiinfra.example.org/2027', snippet: 'duplicate', publishedAt: null },
    { title: 'Founder party', url: 'https://partiful.com/e/abc', snippet: 'RSVP', publishedAt: null },
    { title: 'AI meetup', url: 'https://www.eventbrite.com/e/ai-123', snippet: 'Tickets', publishedAt: null },
    { title: 'Insecure', url: 'http://insecure.example.com/', snippet: '', publishedAt: null },
  ]);
  const budget = { workspaceId, projectId };
  const response = await webSearch({ q: 'AI infrastructure conference San Francisco 2027 sponsorship', count: 10 }, { provider, budget });
  assert.equal(response.provider, 'stub');
  assert.equal(response.droppedBlocked, 1);
  assert.deepEqual(response.results.map(item => [item.url, item.verifiable]), [['https://aiinfra.example.org/2027', true], ['https://www.eventbrite.com/e/ai-123', false], ['http://insecure.example.com/', false]]);
  assert.equal(readToolUsage(workspaceId, projectId)[0].used, 1);

  setToolBudget(workspaceId, projectId, 'search', 1);
  let called = 0;
  const counting = { name: 'stub' as const, search: async () => { called++; return []; } };
  await assert.rejects(webSearch({ q: 'another query', count: 5 }, { provider: counting, budget }), ToolBudgetExhausted);
  assert.equal(called, 0, 'an exhausted budget stops the provider call');
  await assert.rejects(webSearch({ q: 'ok query', count: 5 }, { provider: null }), SearchUnavailable);
  await assert.rejects(webSearch({ q: 'x', count: 5 }, { provider }), /3-300 characters/);
});

test('the search provider is chosen by environment and each adapter sends its documented request', async () => {
  assert.equal(searchProviderFromEnv({}), null);
  assert.throws(() => searchProviderFromEnv({ SEARCH_PROVIDER: 'brave' }), /needs BRAVE_SEARCH_API_KEY/);
  assert.throws(() => searchProviderFromEnv({ SEARCH_PROVIDER: 'google' }), /Unknown SEARCH_PROVIDER/);
  assert.equal(searchProviderFromEnv({ SEARCH_PROVIDER: 'tavily', TAVILY_API_KEY: 'k' })?.name, 'tavily');
  assert.equal(searchProviderFromEnv({ SEARCH_PROVIDER: 'exa', EXA_API_KEY: 'k' })?.name, 'exa');
  const signal = new AbortController().signal;

  const brave = recordingFetcher(() => Response.json({ web: { results: [{ title: 'Summit', url: 'https://s.example/', description: 'Feb 10', page_age: '2027-01-01' }] } }));
  let braveHeaders: Headers | undefined;
  const braveFetch = (async (input: URL | RequestInfo, init?: RequestInit) => { braveHeaders = new Headers(init?.headers); return brave.fetcher(input, init); }) as typeof fetch;
  assert.deepEqual(await new BraveSearchProvider('brave-key', braveFetch).search({ q: 'ai summit', count: 5 }, signal), [{ title: 'Summit', url: 'https://s.example/', snippet: 'Feb 10', publishedAt: '2027-01-01' }]);
  assert.equal(brave.calls[0], 'https://api.search.brave.com/res/v1/web/search?q=ai+summit&count=5');
  assert.equal(braveHeaders?.get('x-subscription-token'), 'brave-key');

  let tavilyBody: unknown; let tavilyAuth: string | null = null;
  const tavily = (async (_input: URL | RequestInfo, init?: RequestInit) => { tavilyBody = JSON.parse(String(init?.body)); tavilyAuth = new Headers(init?.headers).get('authorization'); return Response.json({ results: [{ title: 'T', url: 'https://t.example/', content: 'c' }] }); }) as typeof fetch;
  assert.equal((await new TavilySearchProvider('tvly-key', tavily).search({ q: 'ai summit', count: 3 }, signal))[0].snippet, 'c');
  assert.deepEqual(tavilyBody, { query: 'ai summit', max_results: 3, search_depth: 'basic' });
  assert.equal(tavilyAuth, 'Bearer tvly-key');

  let exaKey: string | null = null;
  const exa = (async (_input: URL | RequestInfo, init?: RequestInit) => { exaKey = new Headers(init?.headers).get('x-api-key'); return Response.json({ results: [{ title: 'E', url: 'https://e.example/', highlights: ['one', 'two'], publishedDate: '2027-01-02' }] }); }) as typeof fetch;
  assert.deepEqual(await new ExaSearchProvider('exa-key', exa).search({ q: 'ai summit', count: 3 }, signal), [{ title: 'E', url: 'https://e.example/', snippet: 'one two', publishedAt: '2027-01-02' }]);
  assert.equal(exaKey, 'exa-key');
  await assert.rejects(new BraveSearchProvider('k', (async () => new Response('', { status: 429 })) as typeof fetch).search({ q: 'q', count: 1 }, signal), /HTTP 429/);
});

// --- Render ------------------------------------------------------------------

test('rendering follows the same registry, address and budget rules', async (t) => {
  const { workspaceId, projectId } = setup(t);
  const budget = { workspaceId, projectId };
  const provider = new StubRenderProvider('<html><body><div id="app">AI Infra Summit · Feb 10</div><script>x()</script></body></html>');
  await assert.rejects(renderPage('https://partiful.com/e/abc', { provider, purpose: 'verify', resolve: publicDns, budget }), SourceRefused);
  await assert.rejects(renderPage('https://conf.example.org/', { provider, purpose: 'verify', resolve: dnsFor({ 'conf.example.org': ['192.168.0.2'] }), budget }), /public addresses/);
  assert.equal(readToolUsage(workspaceId, projectId)[2].used, 0);
  const page = await renderPage('https://conf.example.org/', { provider, purpose: 'verify', resolve: publicDns, budget });
  assert.equal(page.text, 'AI Infra Summit · Feb 10');
  assert.equal(readToolUsage(workspaceId, projectId)[2].used, 1);
  await assert.rejects(renderPage('https://conf.example.org/', { provider: new StubRenderProvider('<p>x</p>', 'https://other.example.net/'), purpose: 'verify', resolve: publicDns }), /navigated to another host/);
  await assert.rejects(renderPage('https://conf.example.org/', { provider: null, purpose: 'verify' }), /not configured/);
  setToolBudget(workspaceId, projectId, 'render', 1);
  await assert.rejects(renderPage('https://conf.example.org/', { provider, purpose: 'verify', resolve: publicDns, budget }), ToolBudgetExhausted);
});

test('Cloudflare Browser Rendering is called with the account, token and page URL', async () => {
  let called: { url: string; auth: string | null; body: unknown } | undefined;
  const fetcher = (async (input: URL | RequestInfo, init?: RequestInit) => {
    called = { url: String(input), auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) };
    return Response.json({ success: true, result: '<p>Rendered</p>' });
  }) as typeof fetch;
  const result = await new CloudflareRenderProvider('acct 1', 'cf-token', fetcher).render(new URL('https://conf.example.org/'), { timeoutMs: 1000 });
  assert.equal(result.html, '<p>Rendered</p>');
  assert.deepEqual(called, { url: 'https://api.cloudflare.com/client/v4/accounts/acct%201/browser-rendering/content', auth: 'Bearer cf-token', body: { url: 'https://conf.example.org/' } });
  await assert.rejects(new CloudflareRenderProvider('a', 't', (async () => Response.json({ success: false })) as typeof fetch).render(new URL('https://conf.example.org/'), { timeoutMs: 1000 }), /no page content/);
});
