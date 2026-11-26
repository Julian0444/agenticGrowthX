import { randomUUID } from 'node:crypto';
import type { EmailProvider, EmailSendResult, OutgoingEmail } from './email';

// A provider that delivers nothing. It records what it was asked to send so
// tests (and the demo) can see the exact content, and marks every result simulated.

export class FakeEmailProvider implements EmailProvider {
  readonly name = 'fake';
  readonly sent: Array<OutgoingEmail & { providerMessageId: string }> = [];
  constructor(readonly account = 'outreach@demo.growthx.invalid', private readonly failWith: string | null = null) {}

  async send(message: OutgoingEmail): Promise<EmailSendResult> {
    if (this.failWith) throw new Error(this.failWith);
    const providerMessageId = `<fake-${randomUUID()}@growthx.invalid>`;
    this.sent.push({ ...message, providerMessageId });
    return { providerMessageId, simulated: true };
  }
}
