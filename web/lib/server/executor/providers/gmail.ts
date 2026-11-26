import { database as db } from '@growthx/storage';
import type { SendEmailPayload } from '../../../contracts/approval';
import type { EmailProvider, EmailSendResult } from './email';
import { open, seal } from './secret-box';

// Sending as the client from their own Gmail mailbox. OAuth asks only for
// gmail.send (plus the address it sends from); the refresh token is stored
// sealed. Endpoints follow Google's OAuth 2.0 web-server flow and the Gmail
// API users.messages.send method.

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
export const GMAIL_SCOPES = ['https://www.googleapis.com/auth/gmail.send', 'openid', 'email'];

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export function googleConfigFromEnv(env: Record<string, string | undefined> = process.env): GoogleOAuthConfig | null {
  const clientId = env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  const base = env.APP_BASE_URL?.trim().replace(/\/$/, '');
  return clientId && clientSecret && base ? { clientId, clientSecret, redirectUri: `${base}/api/mailbox/google/callback` } : null;
}

export function googleAuthorizationUrl(config: GoogleOAuthConfig, state: string): string {
  const url = new URL(GOOGLE_AUTH_URL);
  url.search = new URLSearchParams({
    client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code', scope: GMAIL_SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  }).toString();
  return url.toString();
}

interface TokenResponse { access_token?: string; expires_in?: number; refresh_token?: string; id_token?: string; scope?: string; error?: string; error_description?: string }

async function tokenRequest(fetcher: typeof fetch, body: Record<string, string>): Promise<TokenResponse> {
  const response = await fetcher(GOOGLE_TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });
  const json = await response.json().catch(() => ({})) as TokenResponse;
  if (!response.ok || json.error) throw new Error(`Google refused the token request${json.error ? ` (${json.error})` : ''}.`);
  return json;
}

/** The email in an ID token received directly from Google's token endpoint over TLS. */
function emailFromIdToken(idToken: string | undefined): string | null {
  const payload = idToken?.split('.')[1];
  if (!payload) return null;
  try { const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { email?: string; email_verified?: boolean }; return claims.email && claims.email_verified !== false ? claims.email.toLowerCase() : null; }
  catch { return null; }
}

/** Exchange the OAuth code and store the sealed tokens for the workspace. */
export async function connectGmail(workspaceId: string, input: { code: string; config: GoogleOAuthConfig; secret: string; connectedBy: string; fetcher?: typeof fetch; now?: Date }): Promise<{ email: string }> {
  const tokens = await tokenRequest(input.fetcher ?? fetch, { code: input.code, client_id: input.config.clientId, client_secret: input.config.clientSecret, redirect_uri: input.config.redirectUri, grant_type: 'authorization_code' });
  const email = emailFromIdToken(tokens.id_token);
  if (!tokens.refresh_token || !email) throw new Error('Google did not return offline access for a verified address; connect again and allow sending.');
  if (!tokens.scope?.split(' ').includes(GMAIL_SCOPES[0])) throw new Error('Sending permission was not granted.');
  const now = input.now ?? new Date();
  const timestamp = now.toISOString();
  db().prepare(`INSERT INTO mailbox_connections(workspace_id, provider, email, refresh_token_enc, access_token_enc, access_expires_at, scopes, connected_by, created_at, updated_at)
    VALUES(?, 'gmail', ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(workspace_id) DO UPDATE SET email = excluded.email, refresh_token_enc = excluded.refresh_token_enc, access_token_enc = excluded.access_token_enc,
      access_expires_at = excluded.access_expires_at, scopes = excluded.scopes, connected_by = excluded.connected_by, updated_at = excluded.updated_at`)
    .run(workspaceId, email, seal(tokens.refresh_token, input.secret), tokens.access_token ? seal(tokens.access_token, input.secret) : null,
      tokens.access_token && tokens.expires_in ? new Date(now.getTime() + (tokens.expires_in - 60) * 1000).toISOString() : null, tokens.scope ?? '', input.connectedBy, timestamp, timestamp);
  return { email };
}

export function connectedMailbox(workspaceId: string): { email: string; provider: 'gmail'; updatedAt: string } | null {
  const record = db().prepare('SELECT email, provider, updated_at FROM mailbox_connections WHERE workspace_id = ?').get(workspaceId) as Record<string, unknown> | undefined;
  return record ? { email: String(record.email), provider: 'gmail', updatedAt: String(record.updated_at) } : null;
}

export function disconnectMailbox(workspaceId: string): boolean {
  return Number(db().prepare('DELETE FROM mailbox_connections WHERE workspace_id = ?').run(workspaceId).changes) > 0;
}

function encodeHeader(value: string): string {
  // RFC 2047 for non-ASCII subjects; header values never contain line breaks.
  const clean = value.replace(/[\r\n]+/g, ' ');
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

/** A plain-text RFC 5322 message. Header injection is impossible: line breaks are stripped from every header value. */
export function buildMime(message: SendEmailPayload & { from: string; replyTo?: string | null; headers?: Record<string, string> }): string {
  const headers: Array<[string, string]> = [
    ['From', message.from], ['To', message.to], ['Subject', encodeHeader(message.subject)], ['MIME-Version', '1.0'],
    ['Content-Type', 'text/plain; charset="UTF-8"'], ['Content-Transfer-Encoding', 'base64'],
    ...(message.replyTo ? [['Reply-To', message.replyTo] as [string, string]] : []),
    ...Object.entries(message.headers ?? {}).filter(([name]) => /^[A-Za-z][A-Za-z0-9-]{1,60}$/.test(name)),
  ];
  const lines = headers.map(([name, value]) => `${name}: ${value.replace(/[\r\n]+/g, ' ')}`);
  const body = Buffer.from(message.body.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
  return `${lines.join('\r\n')}\r\n\r\n${body}`;
}

export class GmailEmailProvider implements EmailProvider {
  readonly name = 'gmail';
  constructor(readonly account: string, private readonly workspaceId: string, private readonly config: GoogleOAuthConfig, private readonly secret: string, private readonly fetcher: typeof fetch = fetch) {}

  private async accessToken(): Promise<string> {
    const record = db().prepare('SELECT * FROM mailbox_connections WHERE workspace_id = ?').get(this.workspaceId) as Record<string, unknown> | undefined;
    if (!record) throw new Error('No mailbox is connected.');
    if (record.access_token_enc && record.access_expires_at && String(record.access_expires_at) > new Date().toISOString()) return open(String(record.access_token_enc), this.secret);
    const tokens = await tokenRequest(this.fetcher, { refresh_token: open(String(record.refresh_token_enc), this.secret), client_id: this.config.clientId, client_secret: this.config.clientSecret, grant_type: 'refresh_token' });
    if (!tokens.access_token) throw new Error('Google did not return an access token.');
    db().prepare('UPDATE mailbox_connections SET access_token_enc = ?, access_expires_at = ?, updated_at = ? WHERE workspace_id = ?')
      .run(seal(tokens.access_token, this.secret), new Date(Date.now() + Math.max(60, (tokens.expires_in ?? 3600) - 60) * 1000).toISOString(), new Date().toISOString(), this.workspaceId);
    return tokens.access_token;
  }

  async send(message: SendEmailPayload & { from: string; replyTo?: string | null; headers?: Record<string, string> }): Promise<EmailSendResult> {
    const raw = Buffer.from(buildMime({ ...message, from: this.account })).toString('base64url');
    const response = await this.fetcher(GMAIL_SEND_URL, { method: 'POST', headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json' }, body: JSON.stringify({ raw }) });
    const json = await response.json().catch(() => ({})) as { id?: string; threadId?: string; error?: { message?: string } };
    if (!response.ok || !json.id) throw new Error(`Gmail refused the message${json.error?.message ? `: ${json.error.message.slice(0, 200)}` : '.'}`);
    return { providerMessageId: `gmail:${json.id}`, simulated: false };
  }
}
