// Adapted from GrowthX's map-opportunities boundary. This catalog has published
// coordinate metadata, not reviewed location claims or a San Francisco boundary.
import type { DiscoveredEvent } from '../contracts/discovery.ts';
import { CITY_CENTERS } from '../contracts/event-brief.ts';
import type { EventSummary } from '../contracts/event-gtm.ts';
import { evidenceLink } from '../evidence/source-link.ts';

export interface EventPoint {
  event: EventSummary;
  coordinates: [number, number];
  approximate: boolean;
  precisionLabel: string;
}

export function eventPoint(event: EventSummary): EventPoint | null {
  const { latitude, longitude, precision, sourceUrl } = event.location;
  if (latitude === null || longitude === null || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || (latitude === 0 && longitude === 0)) return null;
  if (!precision || /unknown|unlocated|ungeocoded/.test(precision)) return null;
  if (!evidenceLink(sourceUrl ?? event.source?.url ?? null).href) return null;
  const approximate = /centroid|approximate|city/.test(precision);
  return {
    event,
    coordinates: [longitude, latitude],
    approximate,
    precisionLabel: approximate
      ? 'City centroid · approximate area, not an event venue'
      : `Published point · ${precision.replaceAll('_', ' ')} · not independently surveyed`,
  };
}

export interface DiscoveredPoint {
  coordinates: [number, number];
  /** Always true: a discovered event is placed at its city, never at a guessed venue. */
  approximate: true;
  precisionLabel: string;
}

const ONLINE = /\b(online|virtual|remote|livestream|webinar)\b/i;

/** Online events, or ones without a city the map knows, stay in the list only. */
export function isOnlineDiscoveredEvent(event: Pick<DiscoveredEvent, 'city' | 'venue'>): boolean {
  return ONLINE.test(event.city ?? '') || ONLINE.test(event.venue ?? '');
}

/**
 * Discovered events carry no coordinates. One whose city matches a known city
 * center is placed there and labeled approximate; anything else gets no point.
 */
export function discoveredEventPoint(event: Pick<DiscoveredEvent, 'city' | 'venue'>, centers: Record<string, [number, number]> = CITY_CENTERS): DiscoveredPoint | null {
  if (!event.city || isOnlineDiscoveredEvent(event)) return null;
  const city = event.city.split(',')[0].trim().toLowerCase();
  const match = Object.entries(centers).find(([name]) => name.toLowerCase() === city);
  if (!match) return null;
  return { coordinates: [match[1][0], match[1][1]], approximate: true, precisionLabel: `City-level location (${match[0]}) · approximate, not the venue` };
}

export function groupEventPoints(points: EventPoint[]) {
  const groups = new Map<string, { id: string; coordinates: [number, number]; entries: EventPoint[] }>();
  for (const point of points) {
    // Group only identical published points, without changing their coordinates.
    const id = point.coordinates.join(',');
    const group = groups.get(id) ?? { id, coordinates: point.coordinates, entries: [] };
    group.entries.push(point);
    groups.set(id, group);
  }
  return [...groups.values()];
}
