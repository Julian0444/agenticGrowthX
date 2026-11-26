import type { SendEmailPayload } from '../../../contracts/approval';
import type { EmailProvider, EmailSendResult } from './email';

// Fallback sending from a GrowthX-controlled domain through Resend's
// POST /emails endpoint. Used only when no client mailbox is connected and
// EMAIL_PROVIDER=resend.

export const RESEND_SEND_URL = 'https://api.resend.com/emails';

export class ResendEmailProvider implements EmailProvider {
  readonly name = 'resend';
  constructor(readonly account: string, private readonly apiKey: string, private readonly fetcher: typeof fetch = fetch) {}

  async send(message: SendEmailPayload & { from: string; replyTo?: string | null; headers?: Record<string, string> }): Promise<EmailSendResult> {
    const response = await this.fetcher(RESEND_SEND_URL, {
      method: 'POST', headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: this.account, to: [message.to], subject: message.subject, text: message.body, ...(message.replyTo ? { reply_to: message.replyTo } : {}), headers: message.headers ?? {} }),
    });
    const json = await response.json().catch(() => ({})) as { id?: string; message?: string };
    if (!response.ok || !json.id) throw new Error(`Resend refused the message${json.message ? `: ${json.message.slice(0, 200)}` : '.'}`);
    return { providerMessageId: `resend:${json.id}`, simulated: false };
  }
}
