import { database as db } from '@growthx/storage';
import { replyAddress, tokenSecret, unsubscribeToken } from '../outreach/tokens';

// What every real outreach email needs before it leaves (CAN-SPAM, GDPR and
// CASL basics): a working unsubscribe link and one-click header, the sender's
// postal address, a reply path back to the thread, and a per-workspace daily cap.
// This is an engineering baseline, not legal advice.

export interface ComplianceConfig {
  secret: string | null;
  /** The public origin unsubscribe links point at. */
  baseUrl: string | null;
  postalAddress: string | null;
  /** replies@your-inbound-domain: replies come back as replies+<thread>@… */
  replyBase: string | null;
  dailyCap: number;
}

export const DEFAULT_DAILY_CAP = 50;

export function complianceFromEnv(env: Record<string, string | undefined> = process.env): ComplianceConfig {
  const cap = Number(env.EMAIL_DAILY_CAP);
  return {
    secret: tokenSecret(env), baseUrl: env.APP_BASE_URL?.trim().replace(/\/$/, '') || null, postalAddress: env.OUTREACH_POSTAL_ADDRESS?.trim() || null,
    replyBase: env.INBOUND_REPLY_ADDRESS?.trim() || null, dailyCap: Number.isInteger(cap) && cap >= 0 ? Math.min(cap, 2_000) : DEFAULT_DAILY_CAP,
  };
}

/** Emails this workspace started sending in the 24 hours before now. */
export function sentInLastDay(workspaceId: string, now: Date): number {
  const since = new Date(now.getTime() - 86_400_000).toISOString();
  const record = db().prepare(`SELECT COUNT(*) AS total FROM executions WHERE workspace_id = ? AND kind = 'send_email' AND status IN ('running', 'succeeded') AND started_at > ?`).get(workspaceId, since) as { total: number };
  return Number(record.total);
}

export interface PreparedEmail {
  body: string;
  headers: Record<string, string>;
  replyTo: string | null;
  unsubscribeUrl: string | null;
}

/**
 * The approved body plus the standard footer and headers. Real delivery is
 * refused without an unsubscribe link and a postal address; the fake provider
 * gets the same footer so tests and demos show exactly what would be sent.
 */
export function prepareEmail(input: { workspaceId: string; threadId: string; to: string; body: string; realDelivery: boolean }, config: ComplianceConfig): PreparedEmail | { refused: string } {
  const unsubscribeUrl = config.secret && config.baseUrl ? `${config.baseUrl}/api/unsubscribe?t=${encodeURIComponent(unsubscribeToken(input.workspaceId, input.to, config.secret))}` : null;
  if (input.realDelivery && !unsubscribeUrl) return { refused: 'Real email needs a working unsubscribe link: set OUTREACH_TOKEN_SECRET and APP_BASE_URL.' };
  if (input.realDelivery && !config.postalAddress) return { refused: 'Real email needs the sender’s postal address: set OUTREACH_POSTAL_ADDRESS.' };
  const replyTo = config.secret ? replyAddress(input.threadId, config.replyBase ?? undefined, config.secret) : null;
  const footer = [
    '', '-- ',
    ...(config.postalAddress ? [config.postalAddress] : []),
    unsubscribeUrl ? `Not interested? Reply "unsubscribe" or use this link and we won't email you again: ${unsubscribeUrl}` : 'Not interested? Reply "unsubscribe" and we won\'t email you again.',
  ].join('\n');
  const headers: Record<string, string> = {};
  if (unsubscribeUrl) {
    headers['List-Unsubscribe'] = `<${unsubscribeUrl}>`;
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }
  return { body: `${input.body.trimEnd()}\n${footer}`, headers, replyTo, unsubscribeUrl };
}
