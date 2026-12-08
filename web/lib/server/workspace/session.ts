import { cookies } from 'next/headers';
import { resolveSession, type ResolvedSession } from './repository';

export const DEMO_SESSION_COOKIE = 'event_gtm_demo_session';

export function demoModeEnabled(): boolean {
  if (process.env.NODE_ENV !== 'production') return process.env.EVENT_GTM_DEMO_ENABLED !== 'false';
  return process.env.EVENT_GTM_DEMO_ENABLED === 'true';
}

/** Read the session token from a raw Cookie header. */
export function sessionTokenFromCookieHeader(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === DEMO_SESSION_COOKIE) {
      try { return decodeURIComponent(value.join('=')); } catch { return null; }
    }
  }
  return null;
}

/** The signed-in session for an API request, or null. Every login is a demo login for now. */
export function getSessionForRequest(request: Request): ResolvedSession | null {
  if (!demoModeEnabled()) return null;
  const token = sessionTokenFromCookieHeader(request.headers.get('cookie'));
  return token ? resolveSession(token) : null;
}

/** The workspace the request's session belongs to; callers never pick a workspace ID. */
export function getWorkspaceForRequest(request: Request): string | null {
  return getSessionForRequest(request)?.workspaceId ?? null;
}

/** Same as getWorkspaceForRequest, for server components that have no Request. */
export async function getWorkspaceForPage(): Promise<string | null> {
  if (!demoModeEnabled()) return null;
  const token = (await cookies()).get(DEMO_SESSION_COOKIE)?.value;
  return token ? resolveSession(token)?.workspaceId ?? null : null;
}

/**
 * True when a request carries an Origin from another site. `next dev` reports
 * request.url as localhost even when the page is open on 127.0.0.1, so the
 * Origin is also accepted when it names the host the browser actually used.
 */
export function crossOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin || origin === new URL(request.url).origin) return false;
  try { return new URL(origin).host !== request.headers.get('host'); } catch { return true; }
}

export function sessionCookie(token: string, expiresAt: string) {
  return {
    name: DEMO_SESSION_COOKIE, value: token,
    options: {
      httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict' as const, path: '/',
      maxAge: Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000)),
    },
  };
}

export async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown> {
  const rawLength = Number(request.headers.get('content-length') ?? 0);
  if (rawLength > maxBytes) throw new TypeError('Request body is too large.');
  if (!request.body) throw new TypeError('A JSON request body is required.');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new TypeError('Request body is too large.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(bytes)) as unknown; }
  catch { throw new TypeError('Request body must be valid JSON.'); }
}
