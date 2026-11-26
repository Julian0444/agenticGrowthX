import { readUtm } from './utm';

// Normalizers from provider payloads to metric rows. Payload shapes vary and
// were not all checked against live APIs; each accepts the documented field
// names and common alternatives, and ignores anything it cannot read rather
// than guessing. No personal data (guest names or emails) is kept.

export type MetricName = 'registration' | 'attendance' | 'open' | 'click' | 'reply' | 'meeting' | 'cost';
export type MetricSource = 'luma' | 'email' | 'hubspot' | 'approval' | 'manual';

export interface MetricInput {
  metric: MetricName;
  value: number;
  unit?: string | null;
  source: MetricSource;
  /** The provider's ID for the underlying event: re-ingesting the same one is a no-op. */
  sourceRef: string;
  occurredAt: string;
  metadata?: Record<string, unknown>;
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const str = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null;
const time = (...values: unknown[]): string | null => {
  for (const value of values) { const text = str(value); if (text && !Number.isNaN(Date.parse(text))) return new Date(text).toISOString(); }
  return null;
};

/**
 * Luma guest list pages (GET /v1/events/get-guests): entries[].guest with an
 * id, an approval status, registered_at and checked_in_at. Approved guests
 * count as registrations; checked-in guests also count as attendance.
 */
export function metricsFromLumaGuests(page: unknown, eventId: string): MetricInput[] {
  const root = obj(page);
  const entries = Array.isArray(root.entries) ? root.entries : Array.isArray(root.guests) ? root.guests : [];
  const metrics: MetricInput[] = [];
  for (const entry of entries) {
    const guest = obj(obj(entry).guest ?? entry);
    const id = str(guest.api_id) ?? str(guest.id);
    if (!id) continue;
    const status = (str(guest.approval_status) ?? str(guest.status) ?? 'approved').toLowerCase();
    const registeredAt = time(guest.registered_at, guest.created_at);
    if (status === 'approved' && registeredAt) {
      const utm = readUtm(str(guest.registration_url) ?? str(obj(guest.utm).url) ?? null);
      metrics.push({ metric: 'registration', value: 1, source: 'luma', sourceRef: `${eventId}:${id}`, occurredAt: registeredAt, metadata: { eventId, ...(Object.keys(utm).length ? { utm } : {}) } });
    }
    const checkedInAt = time(guest.checked_in_at);
    if (checkedInAt) metrics.push({ metric: 'attendance', value: 1, source: 'luma', sourceRef: `${eventId}:${id}`, occurredAt: checkedInAt, metadata: { eventId } });
  }
  return metrics;
}

/** Email provider events (Svix-style webhooks): email.opened and email.clicked, keyed by the delivery ID. */
export function metricFromEmailEvent(payload: unknown, deliveryId: string): MetricInput | null {
  const root = obj(payload);
  const type = (str(root.type) ?? str(root.event) ?? '').toLowerCase();
  const data = obj(root.data ?? root);
  const metric: MetricName | null = /open/.test(type) ? 'open' : /click/.test(type) ? 'click' : null;
  if (!metric) return null;
  const emailId = str(data.email_id) ?? str(data.emailId) ?? str(data.message_id);
  const occurredAt = time(data.created_at, root.created_at, data.timestamp) ?? new Date().toISOString();
  const link = str(obj(data.click).link) ?? str(data.link) ?? str(data.url);
  return { metric, value: 1, source: 'email', sourceRef: deliveryId, occurredAt, metadata: { emailId, ...(link ? { utm: readUtm(link) } : {}) } };
}

/**
 * HubSpot meetings (CRM v3 objects search, properties hs_meeting_start_time
 * and hs_meeting_outcome). Cancelled or no-show meetings are not counted.
 */
export function metricsFromHubspotMeetings(page: unknown): MetricInput[] {
  const results = Array.isArray(obj(page).results) ? obj(page).results as unknown[] : [];
  const metrics: MetricInput[] = [];
  for (const result of results) {
    const record = obj(result);
    const id = str(record.id);
    const properties = obj(record.properties);
    const startedAt = time(properties.hs_meeting_start_time, properties.hs_timestamp);
    const outcome = (str(properties.hs_meeting_outcome) ?? 'SCHEDULED').toUpperCase();
    if (!id || !startedAt || ['CANCELED', 'CANCELLED', 'NO_SHOW'].includes(outcome)) continue;
    metrics.push({ metric: 'meeting', value: 1, source: 'hubspot', sourceRef: id, occurredAt: startedAt, metadata: { outcome } });
  }
  return metrics;
}
