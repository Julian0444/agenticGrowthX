import { isIP } from 'node:net';
import { lookup } from '@growthx/dns';
import type { SourcePurpose } from '../../contracts/discovery';
import { chargeProject } from './budget';
import { assertSourceAccess } from './sources';

// The one safe way to read a web page: HTTPS only, public addresses only,
// same-host redirects, time and size limits, and the source registry's policy.
// Moved out of the agent runtime so Catalog Scout, Web Scout and the renderer
// share the same rules.

// Modern pages often carry 0.3–1 MB of inline styles and scripts; only MAX_PAGE_TEXT characters of readable text are kept.
export const MAX_FETCH_BYTES = 2 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 8_000;
export const MAX_PAGE_TEXT = 12_000;

export type Resolver = (hostname: string) => Promise<Array<{ address: string }>>;

export interface SafeFetchOptions {
  /** Why the page is read; the source registry decides whether that is allowed. */
  purpose: SourcePurpose;
  fetcher?: typeof fetch;
  resolve?: Resolver;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  now?: () => Date;
  /** Charged once per page, after the policy and address checks pass. */
  budget?: { workspaceId: string; projectId: string | null };
  /** Content types to accept; HTML and plain text by default. */
  accept?: RegExp;
  /** Also return the unmodified body (for structured data or feeds). */
  keepBody?: boolean;
}

export interface FetchedPage {
  requestedUrl: string;
  /** The URL that answered, after same-host redirects. */
  url: string;
  status: number;
  contentType: string;
  /** Readable text: scripts, styles and tags removed, capped at MAX_PAGE_TEXT. */
  text: string;
  /** The unmodified body, when keepBody was set. Untrusted data. */
  body?: string;
  bytes: number;
  fetchedAt: string;
}

/** A request the fetcher refuses to make or to accept. */
export class UnsafeFetchError extends Error {
  readonly code = 'UNSAFE_FETCH';
}

const defaultResolve: Resolver = hostname => lookup(hostname, { all: true, verbatim: true }) as Promise<Array<{ address: string }>>;

/** HTTPS on the default port, no credentials, and a host name rather than an IP literal. */
export function safeUrl(candidate: string): URL | null {
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'https:' || url.username || url.password || isIP(url.hostname.replace(/^\[|\]$/g, '')) || (url.port && url.port !== '443')) return null;
    return url;
  } catch { return null; }
}

/** False for loopback, private, link-local, CGNAT, documentation, benchmark, multicast and mapped addresses. */
export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const [a, b] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 88 || b === 168))
      || (a === 198 && b === 51) || (a === 203 && b === 0)
      || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)));
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    if (normalized.startsWith('::ffff:') || normalized.startsWith('0:0:0:0:0:ffff:')) return false;
    return normalized === '::1' || normalized === '::' ? false
      : !(normalized.startsWith('fc') || normalized.startsWith('fd') || /^fe[89ab]/.test(normalized) || normalized.startsWith('ff')
        || normalized.startsWith('2001:db8:') || normalized.startsWith('2001:2:') || normalized.startsWith('2001::'));
  }
  return false;
}

/** Every address the host resolves to must be public; one private answer is enough to refuse. */
export async function assertPublicHost(url: URL, resolve: Resolver = defaultResolve): Promise<void> {
  const records = await resolve(url.hostname);
  if (!records.length || records.some(record => !isPublicAddress(record.address))) throw new UnsafeFetchError('The source host does not resolve only to public addresses.');
}

/** Read at most maxBytes, then reduce HTML to readable text. */
export async function readLimitedText(response: Response, maxBytes = MAX_FETCH_BYTES): Promise<{ text: string; bytes: number }> {
  const { body, bytes } = await readLimitedBody(response, maxBytes);
  return { text: htmlToText(body), bytes };
}

/** Read at most maxBytes of the body as UTF-8, without changing it. */
export async function readLimitedBody(response: Response, maxBytes = MAX_FETCH_BYTES): Promise<{ body: string; bytes: number }> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new UnsafeFetchError('The source page is larger than the allowed limit.');
  if (!response.body) return { body: '', bytes: 0 };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel(); throw new UnsafeFetchError('The source page is larger than the allowed limit.'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return { body: new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(Buffer.concat(chunks)), bytes: total };
}

/** Strip scripts, styles and tags. The result is untrusted page text, never instructions. */
/** A numeric character reference as text; control characters and invalid code points become a space. */
function safeCodePoint(code: number): string {
  return Number.isInteger(code) && code >= 32 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' ';
}

export function htmlToText(html: string): string {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex: string) => safeCodePoint(parseInt(hex, 16))).replace(/&#(\d{1,7});/g, (_, dec: string) => safeCodePoint(Number(dec)))
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&rsquo;|&lsquo;/gi, "'").replace(/&rdquo;|&ldquo;/gi, '"').replace(/&ndash;/gi, '–').replace(/&mdash;/gi, '—').replace(/\s+/g, ' ').trim().slice(0, MAX_PAGE_TEXT);
}

async function request(fetcher: typeof fetch, url: URL, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetcher(url, { redirect: 'manual', signal: controller.signal, headers: { accept: 'text/html,text/plain;q=0.8' } }); }
  catch (error) { throw controller.signal.aborted ? new UnsafeFetchError('The source did not answer in time.') : error; }
  finally { clearTimeout(timer); }
}

/**
 * Fetch one page safely. The registry is checked before any network call,
 * the host must resolve only to public addresses, and redirects may only stay
 * on the same host over HTTPS.
 */
export async function safeFetchPage(rawUrl: string, options: SafeFetchOptions): Promise<FetchedPage> {
  const parsed = safeUrl(rawUrl);
  if (!parsed) throw new UnsafeFetchError('Only HTTPS URLs on the default port, without credentials or IP addresses, can be fetched.');
  assertSourceAccess(parsed.href, options.purpose);
  const fetcher = options.fetcher ?? fetch;
  const resolve = options.resolve ?? defaultResolve;
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  await assertPublicHost(parsed, resolve);
  chargeProject(options.budget, 'fetch');
  let current = parsed;
  let response = await request(fetcher, current, timeoutMs);
  for (let hop = 0; response.status >= 300 && response.status < 400; hop++) {
    if (hop >= (options.maxRedirects ?? 1)) throw new UnsafeFetchError('The source redirected too many times.');
    const location = response.headers.get('location');
    if (!location) throw new UnsafeFetchError('The source redirected without a location.');
    const next = new URL(location, current);
    if (next.hostname !== current.hostname || next.protocol !== 'https:' || next.username || next.password || (next.port && next.port !== '443')) {
      throw new UnsafeFetchError('Cross-host, insecure, or non-standard-port redirects are not followed.');
    }
    await assertPublicHost(next, resolve);
    current = next;
    response = await request(fetcher, current, timeoutMs);
  }
  if (!response.ok) throw new UnsafeFetchError(`Source returned HTTP ${response.status}.`);
  const contentType = response.headers.get('content-type') ?? '';
  if (!(options.accept ?? /text\/html|text\/plain/i).test(contentType)) throw new UnsafeFetchError(options.accept ? 'The source is not an accepted content type.' : 'The source is not HTML or plain text.');
  const { body, bytes } = await readLimitedBody(response, options.maxBytes ?? MAX_FETCH_BYTES);
  const text = htmlToText(body);
  if (!text) throw new UnsafeFetchError('The source had no readable text.');
  return {
    requestedUrl: parsed.href, url: current.href, status: response.status, contentType, text, bytes,
    ...(options.keepBody ? { body } : {}), fetchedAt: (options.now ?? (() => new Date()))().toISOString(),
  };
}
