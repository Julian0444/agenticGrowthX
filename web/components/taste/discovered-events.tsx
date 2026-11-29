'use client';

import { ExternalLink, Globe2, MapPin } from 'lucide-react';
import type { WorkspaceOpportunity } from '@/lib/contracts/agent-workspace';
import type { DiscoveredEventView } from '@/lib/contracts/discovery';
import { discoveredEventPoint, isOnlineDiscoveredEvent } from '@/lib/map/event-points';
import { evidenceLink } from '@/lib/evidence/source-link';

// Events Web Scout found on the live web, next to the team's plan. Every field
// is a claim from a cited page, so each card says how well the sources agree
// and where it sits on the map (city-level only, or not at all).

type Agreement = 'conflicting' | 'supported' | 'needs_review';

function agreement(event: DiscoveredEventView): Agreement {
  if (event.claimCounts.conflicting > 0) return 'conflicting';
  if (event.claimCounts.supported > 0 && event.claimCounts.pending === 0) return 'supported';
  return 'needs_review';
}

const AGREEMENT_LABEL: Record<Agreement, string> = {
  conflicting: 'Sources disagree',
  supported: 'Sources agree · not verified by you',
  needs_review: 'Needs review',
};

function locationNote(event: DiscoveredEventView): string {
  if (isOnlineDiscoveredEvent(event)) return 'Online · list only, not on the map';
  const point = discoveredEventPoint(event);
  if (point) return point.precisionLabel;
  return event.city ? `${event.city} · not on the map (no known city location)` : 'Location unknown · not on the map';
}

function dateLabel(event: DiscoveredEventView): string {
  if (!event.startsOn) return 'Date unknown';
  const format = (value: string) => new Date(`${value}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  return event.endsOn && event.endsOn !== event.startsOn ? `${format(event.startsOn)} – ${format(event.endsOn)}` : format(event.startsOn);
}

export function DiscoveredEventList({ events, planned, selectedId, onSelect }: {
  events: DiscoveredEventView[]; planned: WorkspaceOpportunity[]; selectedId?: string; onSelect: (id: string) => void;
}) {
  // An event already in the plan as a catalog opportunity is shown there, not twice.
  const plannedEditions = new Set(planned.map(item => item.catalogEventId).filter(Boolean));
  // An event already in the plan (from the catalog or as a web find) is listed there, not twice.
  const shown = events.filter(event => (!event.catalogEditionId || !plannedEditions.has(event.catalogEditionId)) && !planned.some(item => item.evidenceIds.includes(`discovered:${event.id}`)));
  if (!shown.length) return null;
  return <section className="tg-discovered" aria-labelledby="tg-discovered-title">
    <div className="tg-discovered-heading"><Globe2 size={14} aria-hidden="true" /><h2 id="tg-discovered-title">Found on the web</h2><span>{shown.length}</span></div>
    <p className="tg-discovered-note">Web Scout found these on public pages. Each detail cites its page and is not yet verified.</p>
    <ul>{shown.map(event => {
      const state = agreement(event);
      return <li key={event.id} className={`tg-discovered-card state-${state}`} data-selected={selectedId === event.id} data-discovered-id={event.id}>
        <button type="button" className="tg-discovered-main" onClick={() => onSelect(event.id)}>
          <span className={`tg-discovered-state state-${state}`}><i aria-hidden="true" />{AGREEMENT_LABEL[state]}{event.conflictingFields.length > 0 && ` (${event.conflictingFields.join(', ')})`}</span>
          <strong>{event.title}</strong>
          <span className="tg-discovered-meta">{dateLabel(event)}{event.catalogEditionId ? ' · also in the research catalog' : ''}</span>
          <span className="tg-discovered-meta"><MapPin size={11} aria-hidden="true" />{locationNote(event)}</span>
        </button>
        <div className="tg-discovered-sources" aria-label={`Sources for ${event.title}`}>{event.sources.slice(0, 3).map(source => {
          const link = evidenceLink(source.url);
          return link.href ? <a key={source.url} href={link.href} target="_blank" rel="noreferrer noopener">{source.host}<ExternalLink size={10} aria-hidden="true" /></a> : <span key={source.url}>{source.host}</span>;
        })}{event.sources.length > 3 && <span>+{event.sources.length - 3}</span>}</div>
      </li>;
    })}</ul>
  </section>;
}
