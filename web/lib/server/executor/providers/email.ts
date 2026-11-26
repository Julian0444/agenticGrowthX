import type { SendEmailPayload } from '../../../contracts/approval';
import { FakeEmailProvider } from './fake';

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

export interface EmailProvider {
  readonly name: string;
  /** The mailbox messages are sent from. */
  readonly account: string;
  send(message: SendEmailPayload & { from: string; headers?: Record<string, string> }): Promise<EmailSendResult>;
}

/**
 * The configured email provider. EMAIL_PROVIDER=fake (the default outside
 * production) records sends without delivering them. Real providers arrive
 * with M3.5; until then any other value is refused rather than guessed.
 */
export function emailProviderFromEnv(env: Record<string, string | undefined> = process.env): EmailProvider | null {
  const name = (env.EMAIL_PROVIDER?.trim().toLowerCase()) || (env.NODE_ENV === 'production' ? '' : 'fake');
  if (!name || name === 'none') return null;
  if (name === 'fake') return new FakeEmailProvider(env.EMAIL_FROM?.trim() || 'outreach@demo.growthx.invalid');
  throw new Error(`EMAIL_PROVIDER=${name} is not supported yet.`);
}
