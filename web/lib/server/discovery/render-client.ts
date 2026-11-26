import type { SourcePurpose } from '../../contracts/discovery';
import { chargeProject } from './budget';
import { UnsafeFetchError, assertPublicHost, htmlToText, safeUrl, type Resolver } from './fetch';
import { assertSourceAccess } from './sources';

// Rendering for JavaScript-heavy pages, behind one interface. RENDER_PROVIDER
// chooses Cloudflare Browser Rendering (cloudflare) or a local headless Chrome
// via Playwright (playwright). The same registry, address and budget rules as
// safeFetchPage apply; the browser itself is also kept off private addresses.

export type RenderProviderName = 'cloudflare' | 'playwright' | 'stub';

export interface RenderProvider {
  readonly name: RenderProviderName;
  /** Return the rendered HTML and the URL the browser ended on. */
  render(url: URL, options: { timeoutMs: number; resolve?: Resolver }): Promise<{ html: string; finalUrl: string }>;
}

export interface RenderedPage {
  requestedUrl: string;
  url: string;
  text: string;
  /** The rendered HTML. Untrusted data. */
  html: string;
  provider: RenderProviderName;
  renderedAt: string;
}

export const MAX_RENDER_BYTES = 1024 * 1024;
const RENDER_TIMEOUT_MS = 20_000;

/** Cloudflare Browser Rendering REST API: POST /accounts/{id}/browser-rendering/content. */
export class CloudflareRenderProvider implements RenderProvider {
  readonly name = 'cloudflare';
  constructor(private readonly accountId: string, private readonly apiToken: string, private readonly fetcher: typeof fetch = fetch) {}
  async render(url: URL, options: { timeoutMs: number }): Promise<{ html: string; finalUrl: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    try {
      const response = await this.fetcher(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.accountId)}/browser-rendering/content`, {
        method: 'POST', signal: controller.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiToken}` },
        body: JSON.stringify({ url: url.href }),
      });
      if (!response.ok) throw new UnsafeFetchError(`Browser Rendering returned HTTP ${response.status}.`);
      const data = await response.json() as { success?: boolean; result?: unknown };
      if (data.success !== true || typeof data.result !== 'string') throw new UnsafeFetchError('Browser Rendering returned no page content.');
      return { html: data.result, finalUrl: url.href };
    } catch (error) {
      throw controller.signal.aborted ? new UnsafeFetchError('The page did not render in time.') : error;
    } finally { clearTimeout(timer); }
  }
}

/**
 * Local headless Chrome. Every request the page makes is checked: HTTPS (or
 * data:) only, and hosts must resolve to public addresses.
 */
export class PlaywrightRenderProvider implements RenderProvider {
  readonly name = 'playwright';
  async render(url: URL, options: { timeoutMs: number; resolve?: Resolver }): Promise<{ html: string; finalUrl: string }> {
    // Loaded only when used, so the Cloudflare bundle never includes it.
    const moduleName = 'playwright';
    const { chromium } = await import(/* @vite-ignore */ moduleName) as typeof import('playwright');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage();
      const checked = new Map<string, boolean>();
      await page.route('**/*', async route => {
        const target = new URL(route.request().url());
        if (target.protocol === 'data:') return route.continue();
        let allowed = checked.get(target.hostname);
        if (allowed === undefined) {
          allowed = safeUrl(target.href) !== null && await assertPublicHost(target, options.resolve).then(() => true, () => false);
          checked.set(target.hostname, allowed);
        }
        return allowed ? route.continue() : route.abort('blockedbyclient');
      });
      await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: options.timeoutMs });
      await page.waitForLoadState('networkidle', { timeout: Math.min(5_000, options.timeoutMs) }).catch(() => undefined);
      return { html: await page.content(), finalUrl: page.url() };
    } finally { await browser.close(); }
  }
}

/** Returns fixed HTML for tests. */
export class StubRenderProvider implements RenderProvider {
  readonly name = 'stub';
  constructor(private readonly html: string, private readonly finalUrl?: string) {}
  async render(url: URL): Promise<{ html: string; finalUrl: string }> { return { html: this.html, finalUrl: this.finalUrl ?? url.href }; }
}

/** The configured renderer, or null when rendering is not set up. */
export function renderProviderFromEnv(env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch): RenderProvider | null {
  const name = env.RENDER_PROVIDER?.trim().toLowerCase();
  if (!name) return null;
  if (name === 'playwright') return new PlaywrightRenderProvider();
  if (name === 'cloudflare') {
    const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
    const token = env.CLOUDFLARE_BROWSER_RENDERING_TOKEN?.trim();
    if (!accountId || !token) throw new UnsafeFetchError('RENDER_PROVIDER=cloudflare needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_BROWSER_RENDERING_TOKEN.');
    return new CloudflareRenderProvider(accountId, token, fetcher);
  }
  throw new UnsafeFetchError(`Unknown RENDER_PROVIDER "${name}". Use cloudflare or playwright.`);
}

/** Render one page under the same rules as safeFetchPage, then reduce it to text. */
export async function renderPage(rawUrl: string, options: {
  provider: RenderProvider | null;
  purpose: SourcePurpose;
  budget?: { workspaceId: string; projectId: string | null };
  resolve?: Resolver;
  timeoutMs?: number;
  now?: () => Date;
}): Promise<RenderedPage> {
  if (!options.provider) throw new UnsafeFetchError('Page rendering is not configured. Set RENDER_PROVIDER.');
  const parsed = safeUrl(rawUrl);
  if (!parsed) throw new UnsafeFetchError('Only HTTPS URLs on the default port, without credentials or IP addresses, can be rendered.');
  assertSourceAccess(parsed.href, options.purpose);
  await assertPublicHost(parsed, options.resolve);
  chargeProject(options.budget, 'render');
  const { html, finalUrl } = await options.provider.render(parsed, { timeoutMs: options.timeoutMs ?? RENDER_TIMEOUT_MS, resolve: options.resolve });
  const final = safeUrl(finalUrl);
  if (!final || final.hostname !== parsed.hostname) throw new UnsafeFetchError('The page navigated to another host; its content was not used.');
  if (Buffer.byteLength(html) > MAX_RENDER_BYTES) throw new UnsafeFetchError('The rendered page is larger than the allowed limit.');
  const text = htmlToText(html);
  if (!text) throw new UnsafeFetchError('The rendered page had no readable text.');
  return { requestedUrl: parsed.href, url: final.href, text, html, provider: options.provider.name, renderedAt: (options.now ?? (() => new Date()))().toISOString() };
}

