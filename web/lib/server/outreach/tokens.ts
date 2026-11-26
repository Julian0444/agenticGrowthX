import { createHmac, timingSafeEqual } from 'node:crypto';

// Signed tokens for links and addresses that leave the app: unsubscribe
// links, reply-to addresses and OAuth state. Signing is not a credential for
// any provider; it only proves a token was issued by this deployment.

const DEV_SECRET = 'development-only-outreach-token-secret';

/** OUTREACH_TOKEN_SECRET; a fixed development secret outside production; null in production without one. */
export function tokenSecret(env: Record<string, string | undefined> = process.env): string | null {
  const configured = env.OUTREACH_TOKEN_SECRET?.trim();
  if (configured && configured.length >= 24) return configured;
  return env.NODE_ENV === 'production' ? null : DEV_SECRET;
}

function mac(secret: string, purpose: string, value: string, length: number): string {
  return createHmac('sha256', secret).update(`${purpose}\n${value}`).digest('base64url').slice(0, length);
}

/** Lower-case hex, for address local parts that mail systems may lower-case. */
function hexMac(secret: string, purpose: string, value: string, length: number): string {
  return createHmac('sha256', secret).update(`${purpose}\n${value}`).digest('hex').slice(0, length);
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** A URL-safe token carrying JSON parts and a signature. */
export function signParts(purpose: string, parts: string[], secret: string): string {
  const value = Buffer.from(JSON.stringify(parts)).toString('base64url');
  return `${value}.${mac(secret, purpose, value, 32)}`;
}

export function verifyParts(purpose: string, token: string | null | undefined, secret: string | null): string[] | null {
  if (!token || !secret || token.length > 2_000) return null;
  const [value, signature, extra] = token.split('.');
  if (!value || !signature || extra !== undefined || !same(signature, mac(secret, purpose, value, 32))) return null;
  try {
    const parts = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
    return Array.isArray(parts) && parts.every(part => typeof part === 'string') ? parts as string[] : null;
  } catch { return null; }
}

export function unsubscribeToken(workspaceId: string, address: string, secret: string): string {
  return signParts('unsubscribe', [workspaceId, address.trim().toLowerCase()], secret);
}

export function readUnsubscribeToken(token: string | null | undefined, secret: string | null): { workspaceId: string; address: string } | null {
  const parts = verifyParts('unsubscribe', token, secret);
  return parts && parts.length === 2 ? { workspaceId: parts[0], address: parts[1] } : null;
}

const THREAD_ID = /^thread_([0-9a-f-]{36})$/;

/**
 * A plus-address that routes a reply to its thread: replies+<uuid>.<sig>@domain.
 * The local part stays under the 64-character limit.
 */
export function replyAddress(threadId: string, base: string | undefined, secret: string): string | null {
  const match = threadId.match(THREAD_ID);
  const at = base?.trim().toLowerCase().match(/^([a-z0-9._-]{1,20})@([a-z0-9.-]+\.[a-z]{2,})$/);
  if (!match || !at) return null;
  return `${at[1]}+${match[1]}.${hexMac(secret, 'reply', match[1], 12)}@${at[2]}`;
}

/** The thread a reply-to address points at, if it was issued here. */
export function threadFromReplyAddress(address: string, secret: string | null): string | null {
  if (!secret) return null;
  const match = address.trim().toLowerCase().match(/^[a-z0-9._-]{1,20}\+([0-9a-f-]{36})\.([0-9a-f]{12})@/);
  if (!match) return null;
  const expected = hexMac(secret, 'reply', match[1], 12);
  return same(match[2], expected) ? `thread_${match[1].toLowerCase()}` : null;
}
