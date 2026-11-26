import type { ConfirmedFacts } from './facts';

// The Luma create-event payload, built only from confirmed facts. Per Luma's
// public API (POST https://public-api.luma.com/v1/events/create, checked
// 2026-11-26 against the OpenAPI spec), name, start_at and timezone are
// required; geo_address_json is { type: 'manual', address } for an in-person
// venue. Pure code with no credentials, so agents can prepare a request that
// the executor later sends.

export interface LumaEventPayload {
  name: string;
  start_at: string;
  end_at: string;
  timezone: string;
  description_md: string;
  geo_address_json?: { type: 'manual'; address: string };
  visibility: 'public' | 'private';
}

export type LumaPayloadResult = { ok: true; payload: LumaEventPayload } | { ok: false; missing: string[] };

const DEFAULT_DURATION_MINUTES = 150;

/** The UTC instant for a wall-clock time in a time zone. */
export function zonedTimeToUtc(day: string, time: string, timeZone: string): Date {
  const [year, month, date] = day.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const guess = Date.UTC(year, month - 1, date, hour, minute);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(guess)).reduce<Record<string, number>>((acc, part) => { if (part.type !== 'literal') acc[part.type] = Number(part.value); return acc; }, {});
  const shown = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  return new Date(guess - (shown - guess));
}

/** A payload, or the confirmed facts still missing. Online events (no venue or an "online" venue) omit the address. */
export function buildLumaPayload(facts: ConfirmedFacts, options: { visibility?: 'public' | 'private'; durationMinutes?: number } = {}): LumaPayloadResult {
  const missing: string[] = [];
  if (!facts.title?.trim()) missing.push('title');
  if (!facts.date) missing.push('a confirmed date');
  if (!facts.startTime) missing.push('a confirmed start time (save the date as 2026-11-20T18:30)');
  if (!facts.timezone) missing.push('a confirmed time zone');
  if (missing.length) return { ok: false, missing };
  const start = zonedTimeToUtc(facts.date!, facts.startTime!, facts.timezone!);
  const end = new Date(start.getTime() + (options.durationMinutes ?? DEFAULT_DURATION_MINUTES) * 60_000);
  const online = !facts.location || /\b(online|virtual|zoom|remote)\b/i.test(facts.location);
  return {
    ok: true,
    payload: {
      name: facts.title.trim().slice(0, 200), start_at: start.toISOString(), end_at: end.toISOString(), timezone: facts.timezone!,
      description_md: facts.description.trim().slice(0, 5_000), ...(online ? {} : { geo_address_json: { type: 'manual' as const, address: facts.location! } }),
      visibility: options.visibility ?? 'public',
    },
  };
}
