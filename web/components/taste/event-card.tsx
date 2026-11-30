'use client';
import { useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { EventResultsView } from '@/components/taste/event-results';
import type { WorkspaceOpportunity } from '@/lib/contracts/agent-workspace';
import { ACTION_ROLE, actionsFor, type EventActionId } from '@/lib/contracts/event-actions';
import type { EventFacts } from '@/lib/events/event-facts';
import type { MatchScore } from '@/lib/events/keyword-match';

// The card for an event you might sponsor or attend: what is known about it
// (every value from a cited page), how well it matches the brief and why, what
// the team has produced for it, and the actions, pinned to the bottom.

export function formatEventDates(startsOn: string | null, endsOn: string | null): string | null {
  if (!startsOn) return null;
  const start = new Date(`${startsOn.slice(0, 10)}T12:00:00Z`);
  const end = endsOn && endsOn.slice(0, 10) !== startsOn.slice(0, 10) ? new Date(`${endsOn.slice(0, 10)}T12:00:00Z`) : null;
  const format = (date: Date, options: Intl.DateTimeFormatOptions) => date.toLocaleDateString('en-US', { timeZone: 'UTC', ...options });
  if (!end) return format(start, { month: 'short', day: 'numeric', year: 'numeric' });
  const sameMonth = start.getUTCMonth() === end.getUTCMonth() && start.getUTCFullYear() === end.getUTCFullYear();
  return sameMonth ? `${format(start, { month: 'short', day: 'numeric' })}–${end.getUTCDate()}, ${end.getUTCFullYear()}` : `${format(start, { month: 'short', day: 'numeric' })} – ${format(end, { month: 'short', day: 'numeric', year: 'numeric' })}`;
}

export const originLabel = (facts: EventFacts, action: WorkspaceOpportunity['action']) =>
  `${facts.origin === 'web' ? 'Found on the web' : facts.origin === 'catalog' ? 'Research catalog' : 'Your event'} · ${action === 'sponsor' ? 'Sponsorship' : action === 'attend' ? 'Attend' : action === 'speak' ? 'Speak' : action === 'host' ? 'Host' : 'To review'}`;

export function MatchBadge({ match }: { match: MatchScore }) {
  const level = match.score >= 70 ? 'high' : match.score >= 45 ? 'medium' : 'low';
  return <span className="tg-match" data-level={level} title="Keyword match with your brief and projects">{match.score}<small>match</small></span>;
}

const LOCATION = { match: 'In your area', elsewhere: 'Outside your area', unknown: 'Location unknown' } as const;
const DATES = { in_window: 'In your date window', outside: 'Outside your date window', unknown: 'Date unknown' } as const;

export function EventCard({ opportunity, facts, match, onAction, onOpenApprovals, activeRoles = [] }: {
  opportunity: WorkspaceOpportunity; facts: EventFacts; match?: MatchScore;
  onAction?: (action: EventActionId, opportunityId: string) => Promise<void>; onOpenApprovals?: () => void;
  /** Agents queued or running on this event: their buttons show that they are working. */
  activeRoles?: readonly string[];
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  async function act(action: EventActionId, label: string) {
    if (!onAction) return;
    setBusy(true);
    try { await onAction(action, opportunity.id); setStatus(`${label} started. Results appear in this card as the team finishes; drafts wait in Approvals.`); }
    catch (error) { setStatus(error instanceof Error ? error.message : 'The team could not start.'); }
    finally { setBusy(false); }
  }
  const place = [facts.venue, facts.city, facts.country].filter((item, index, all) => item && all.indexOf(item) === index).join(', ');
  const rows: Array<[string, string | null]> = [
    ['When', formatEventDates(facts.startsOn, facts.endsOn)], ['Where', place || null], ['Format', facts.attendanceMode],
    ['Tickets', facts.price], ['Audience', facts.audienceSize ? `${Number(facts.audienceSize).toLocaleString('en-US')} people` : null], ['Organizer', facts.organizer],
  ];
  return <div className="tg-event-sheet">
    <div className="tg-event-sheet-body">
      {facts.imageUrl && <img className="tg-event-sheet-cover" src={facts.imageUrl} alt="" referrerPolicy="no-referrer" />}
      <header className="tg-event-sheet-head">
        <div><span className="tg-overline">{originLabel(facts, opportunity.action)}</span><h2>{facts.title}</h2></div>
        {match && <MatchBadge match={match} />}
      </header>
      <dl className="tg-event-facts">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd data-unknown={!value}>{value ?? 'Unknown'}</dd></div>)}</dl>
      {match && <section className="tg-match-explain" aria-label="Why it matches">
        <p>{match.matched.length ? <>Matches <b>{match.matched.join(', ')}</b></> : 'No brief keywords found on its pages yet'} · {LOCATION[match.location]} · {DATES[match.dates]}</p>
      </section>}
      {facts.description && <p className="tg-event-sheet-description">{facts.description}</p>}
      {facts.topics.length > 0 && <div className="tg-card-keywords">{facts.topics.slice(0, 10).map(topic => <span key={topic}>{topic}</span>)}</div>}
      {facts.sponsorTiers.length > 0 && <><h4 className="tg-event-sheet-label">Sponsor tiers on the page</h4><ul className="tg-event-tiers">{facts.sponsorTiers.map(tier => <li key={tier}>{tier}</li>)}</ul></>}
      {opportunity.rationale && <><h4 className="tg-event-sheet-label">Team notes</h4><p className="tg-muted">{opportunity.rationale}</p></>}
      {facts.sources.length > 0 && <div className="tg-event-sources"><span>Sources</span>{facts.sources.map(source => <a key={source.url} href={source.url} target="_blank" rel="noreferrer noopener">{source.host}<ExternalLink size={11} aria-hidden="true" /></a>)}{facts.registrationUrl && <a href={facts.registrationUrl} target="_blank" rel="noreferrer noopener">Registration<ExternalLink size={11} aria-hidden="true" /></a>}</div>}
      <p className="tg-event-sheet-note">Details come from the event&apos;s own pages and are not verified until checked.</p>
      <EventResultsView opportunityId={opportunity.id} onOpenApprovals={onOpenApprovals} />
    </div>
    {onAction && <footer className="tg-event-sheet-actions">
      {status && <p role="status">{status}</p>}
      <div>{actionsFor(opportunity.action).map(item => {
        const working = activeRoles.includes(ACTION_ROLE[item.id]);
        return <button key={item.id} type="button" className="tg-secondary" data-working={working} disabled={busy || working} title={working ? 'An agent is already working on this for this event.' : item.detail} onClick={() => act(item.id, item.label)}>{working ? <><span className="tg-spinner" aria-hidden="true" />Working…</> : item.label}</button>;
      })}</div>
    </footer>}
  </div>;
}
