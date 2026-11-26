import { randomUUID } from 'node:crypto';
import type { LumaEventPayload } from '../../campaigns/luma-payload';

// Publishing an event page on Luma. Only the executor calls this, after a
// person approved the exact payload. The API key is scoped to one Luma
// calendar and needs Luma Plus. The create response gives the event id; the
// public URL comes from GET /v1/events/get.

export const LUMA_API = 'https://public-api.luma.com';

export interface LumaResult { eventId: string; url: string | null; simulated: boolean }

export interface LumaProvider {
  readonly name: string;
  readonly account: string;
  createEvent(payload: LumaEventPayload): Promise<LumaResult>;
}

export class HttpLumaProvider implements LumaProvider {
  readonly name = 'luma';
  constructor(private readonly apiKey: string, readonly account = 'Luma calendar', private readonly fetcher: typeof fetch = fetch) {}

  async createEvent(payload: LumaEventPayload): Promise<LumaResult> {
    const headers = { 'x-luma-api-key': this.apiKey, 'content-type': 'application/json', accept: 'application/json' };
    const created = await this.fetcher(`${LUMA_API}/v1/events/create`, { method: 'POST', headers, body: JSON.stringify(payload) });
    const body = await created.json().catch(() => ({})) as { id?: string; api_id?: string; event?: { id?: string; api_id?: string; url?: string }; url?: string; message?: string };
    const eventId = body.id ?? body.api_id ?? body.event?.id ?? body.event?.api_id;
    if (!created.ok || !eventId) throw new Error(`Luma refused the event${body.message ? `: ${String(body.message).slice(0, 200)}` : ` (HTTP ${created.status})`}.`);
    let url = body.url ?? body.event?.url ?? null;
    if (!url) {
      // The event exists either way; a failed lookup only leaves the link unknown.
      try {
        const detail = await this.fetcher(`${LUMA_API}/v1/events/get?event_id=${encodeURIComponent(eventId)}`, { headers });
        const json = await detail.json() as { url?: string; event?: { url?: string } };
        url = json.url ?? json.event?.url ?? null;
      } catch { url = null; }
    }
    return { eventId, url: url && /^https:\/\//.test(url) ? url : null, simulated: false };
  }
}

/** Records events without creating them anywhere. */
export class FakeLumaProvider implements LumaProvider {
  readonly name = 'fake-luma';
  readonly account = 'Demo Luma calendar';
  readonly created: LumaEventPayload[] = [];
  async createEvent(payload: LumaEventPayload): Promise<LumaResult> {
    this.created.push(payload);
    return { eventId: `evt-fake-${randomUUID().slice(0, 8)}`, url: null, simulated: true };
  }
}

/** LUMA_PROVIDER=fake (default outside production) or LUMA_API_KEY for the real calendar. */
export function lumaProviderFromEnv(env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch): LumaProvider | null {
  const key = env.LUMA_API_KEY?.trim();
  if (key) return new HttpLumaProvider(key, env.LUMA_CALENDAR_NAME?.trim() || 'Luma calendar', fetcher);
  const name = env.LUMA_PROVIDER?.trim().toLowerCase() || (env.NODE_ENV === 'production' ? '' : 'fake');
  return name === 'fake' ? new FakeLumaProvider() : null;
}
