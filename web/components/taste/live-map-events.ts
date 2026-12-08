import { CITY_CENTERS } from '@/lib/contracts/event-brief';
import { discoveredEventPoint } from '@/lib/map/event-points';
import type { WorkspaceSnapshot } from '@/lib/contracts/agent-workspace';
import { FALLBACK_VISUAL, type PlanEvent } from './plan-event';

// All copy comes from persisted agent output; only the stand-in cover is shared.
export function liveMapEvents(workspace: WorkspaceSnapshot | null, city = 'San Francisco'): PlanEvent[] {
  if (!workspace) return [];
  return workspace.opportunities.flatMap((opportunity): PlanEvent[] => {
    const event = opportunity.event;
    const sf = event?.city?.toLowerCase().includes(city.toLowerCase()) || (!event && opportunity.action === 'host' && workspace.latestBrief?.geography.toLowerCase().includes(city.toLowerCase()));
    const longitude = event?.location.longitude;
    const latitude = event?.location.latitude;
    if ((longitude == null || latitude == null) && !sf) return [];
    const draft = workspace.drafts.find(item => item.opportunityId === opportunity.id);
    const kind = opportunity.action === 'host' ? 'host' : 'sponsor';
    const title = draft?.fields.title ?? opportunity.title;
    return [{
      ...FALLBACK_VISUAL[kind], ...(draft?.fields.coverImageUrl ? { image: draft.fields.coverImageUrl } : {}), id: opportunity.id, kind, region: sf ? 'sf' : 'world', title, shortTitle: title,
      reason: opportunity.rationale, coordinates: [longitude ?? CITY_CENTERS[city]?.[0] ?? -122.4194, latitude ?? CITY_CENTERS[city]?.[1] ?? 37.7749],
      locationNote: longitude != null && latitude != null ? `Catalog location · ${event?.location.precision ?? 'approximate'}` : kind === 'host' ? 'Proposed city only; no venue has been chosen.' : 'Placed at its city; the catalog records no exact location.',
    }];
  }).concat(discoveredMapEvents(workspace, city));
}

/**
 * Events Web Scout found, placed at their city center only (never a guessed
 * venue). Events already planned as a catalog opportunity are not shown twice;
 * online events and unknown cities stay in the list only.
 */
export function discoveredMapEvents(workspace: WorkspaceSnapshot, city = 'San Francisco'): PlanEvent[] {
  const planned = new Set(workspace.opportunities.map(item => item.catalogEventId).filter(Boolean));
  return (workspace.discoveredEvents ?? []).flatMap((event): PlanEvent[] => {
    if (event.catalogEditionId && planned.has(event.catalogEditionId)) return [];
    const point = discoveredEventPoint(event);
    if (!point) return [];
    const local = event.city?.toLowerCase().includes(city.toLowerCase()) ?? false;
    const sources = `${event.sources.length} source${event.sources.length === 1 ? '' : 's'}`;
    // A pin opens the event's card, so it carries the opportunity's id once the find is in the plan.
    const linked = workspace.opportunities.find(item => item.evidenceIds.includes(`discovered:${event.id}`));
    return [{
      color: FALLBACK_VISUAL.sponsor.color, image: event.details?.imageUrl ?? '', id: linked?.id ?? event.id, kind: 'sponsor', source: 'web', region: local ? 'sf' : 'world', title: event.title, shortTitle: event.title,
      reason: `Found on the web · ${sources} · not yet verified`, coordinates: point.coordinates, locationNote: point.precisionLabel,
    }];
  });
}
