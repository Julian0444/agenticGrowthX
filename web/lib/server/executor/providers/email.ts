import type { SendEmailPayload } from '../../../contracts/approval';
import { tokenSecret } from '../../outreach/tokens';
import { FakeEmailProvider } from './fake';
import { connectedMailbox, GmailEmailProvider, googleConfigFromEnv } from './gmail';
import { ResendEmailProvider } from './resend';

// Email providers for the executor. Only the executor imports this module:
// provider credentials live here and never reach agent code or prompts (the
// import-boundary test enforces that agents/ cannot import executor/).

export interface EmailSendResult {
  /** The provider's message ID, used to match replies and deduplicate. */
  providerMessageId: string;
  /** True when nothing reached a real inbox. */
  simulated: boolean;
  externalUrl?: string | null;
}

export interface OutgoingEmail extends SendEmailPayload {
  from: string;
  replyTo?: string | null;
  headers?: Record<string, string>;
}

export interface EmailProvider {
  readonly name: string;
  /** The mailbox messages are sent from. */
  readonly account: string;
  send(message: OutgoingEmail): Promise<EmailSendResult>;
}

/** Fake and demo providers deliver nothing; every other provider reaches real inboxes. */
export function deliversRealEmail(provider: EmailProvider): boolean {
  return provider.name !== 'fake';
}

/**
 * The deployment-wide provider from EMAIL_PROVIDER: fake (the default outside
 * production) delivers nothing; resend sends from EMAIL_FROM with RESEND_API_KEY.
 */
export function emailProviderFromEnv(env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch): EmailProvider | null {
  const name = (env.EMAIL_PROVIDER?.trim().toLowerCase()) || (env.NODE_ENV === 'production' ? '' : 'fake');
  if (!name || name === 'none') return null;
  if (name === 'fake') return new FakeEmailProvider(env.EMAIL_FROM?.trim() || 'outreach@demo.growthx.invalid');
  if (name === 'resend') {
    const key = env.RESEND_API_KEY?.trim();
    const from = env.EMAIL_FROM?.trim();
    if (!key || !from) throw new Error('EMAIL_PROVIDER=resend needs RESEND_API_KEY and EMAIL_FROM.');
    return new ResendEmailProvider(from, key, fetcher);
  }
  throw new Error(`EMAIL_PROVIDER=${name} is not supported. Use fake, resend, or connect a Gmail mailbox.`);
}

/** The workspace's own connected mailbox when there is one; otherwise the deployment provider. */
export function emailProviderForWorkspace(workspaceId: string, env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch): EmailProvider | null {
  const mailbox = connectedMailbox(workspaceId);
  const config = googleConfigFromEnv(env);
  const secret = tokenSecret(env);
  if (mailbox && config && secret) return new GmailEmailProvider(mailbox.email, workspaceId, config, secret, fetcher);
  return emailProviderFromEnv(env, fetcher);
}
