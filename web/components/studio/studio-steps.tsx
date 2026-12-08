'use client';
import { ExternalLink } from 'lucide-react';
import type { ApprovalItem } from '@/components/approvals/use-approvals';
import { ApprovalCard } from '@/components/approvals/approval-card';
import type { WorkspaceOpportunity } from '@/lib/contracts/agent-workspace';
import type { DiscoveredEventView } from '@/lib/contracts/discovery';
import type { EventFacts } from '@/lib/events/event-facts';
import type { MatchScore } from '@/lib/events/keyword-match';

// What each journey step shows. Every fact carries its source, and anything
// the agents could not confirm says "unknown" instead of a guess.

export interface RankedEvent { opportunity: WorkspaceOpportunity; facts: EventFacts; match?: MatchScore }

const dateText = (facts: EventFacts) => facts.startsOn
  ? new Date(`${facts.startsOn}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
  : 'Date unknown';
const place = (facts: EventFacts) => [facts.city, facts.country].filter(Boolean).join(', ') || (facts.attendanceMode === 'online' ? 'Online' : 'Place unknown');
const ACTION: Record<WorkspaceOpportunity['action'], string> = { sponsor: 'Sponsor', attend: 'Attend', speak: 'Speak', host: 'Host', research: 'Look into' };

export function EventRow({ item, rank, selected, onSelect }: { item: RankedEvent; rank?: number; selected: boolean; onSelect: () => void }) {
  const { opportunity, facts } = item;
  return <li className="st-event" data-selected={selected}>
    <button type="button" onClick={onSelect} aria-expanded={selected}>
      {rank !== undefined && <span className="st-rank">{rank}</span>}
      <span className="st-event-main">
        <b>{facts.title}</b>
        <span className="st-event-meta">{dateText(facts)} · {place(facts)}{facts.origin === 'web' ? ' · found on the web' : ''}</span>
      </span>
      <span className="st-event-side">
        {opportunity.fit !== null ? <span className="st-fit" title="Fit with your brief, 0–100">{opportunity.fit}</span> : <span className="st-fit is-unknown" title="Not scored yet">–</span>}
        <span className="st-tag">{ACTION[opportunity.action]}</span>
      </span>
    </button>
    {selected && <EventDetail item={item} />}
  </li>;
}

function EventDetail({ item }: { item: RankedEvent }) {
  const { opportunity, facts, match } = item;
  return <div className="st-event-detail">
    {opportunity.rationale && <p><b>Why it fits: </b>{opportunity.rationale}</p>}
    <dl>
      <div><dt>Sponsorship price</dt><dd>{facts.price ?? (facts.sponsorTiers.length ? facts.sponsorTiers.join(' · ') : 'Unknown: not published. Ask the organizer.')}</dd></div>
      <div><dt>Organizer</dt><dd>{facts.organizer ?? 'Unknown'}</dd></div>
      <div><dt>Audience size</dt><dd>{facts.audienceSize ?? 'Unknown'}</dd></div>
      {match && <div><dt>Matches your brief on</dt><dd>{match.matched.length ? match.matched.join(', ') : 'No shared keywords'}{match.dates === 'outside' ? ' · outside your dates' : ''}{match.location === 'elsewhere' ? ' · outside your city' : ''}</dd></div>}
    </dl>
    {facts.description && <p className="st-muted">{facts.description}</p>}
    <div className="st-sources">{facts.sources.length ? facts.sources.map(source => <a key={source.url} href={source.url} target="_blank" rel="noreferrer">{source.host}<ExternalLink size={11} aria-hidden="true" /></a>) : <span className="st-muted">No source page saved</span>}</div>
  </div>;
}

export function FoundEvents({ ranked, discovered, selectedId, onSelect, working }: { ranked: RankedEvent[]; discovered: DiscoveredEventView[]; selectedId?: string; onSelect: (id: string) => void; working: boolean }) {
  // Web finds not yet turned into opportunities still count as found.
  const loose = discovered.filter(event => !ranked.some(item => item.opportunity.evidenceIds.includes(`discovered:${event.id}`)));
  if (!ranked.length && !loose.length) return <Empty working={working} text="Atlas searches the live web for upcoming events that match your brief. Each one appears here with the page it came from." />;
  return <>
    <ul className="st-events">{ranked.map(item => <EventRow key={item.opportunity.id} item={item} selected={selectedId === item.opportunity.id} onSelect={() => onSelect(item.opportunity.id)} />)}</ul>
    {loose.length > 0 && <>
      <h3 className="st-subhead">Also found, not yet assessed</h3>
      <ul className="st-events is-loose">{loose.map(event => <li key={event.id} className="st-event"><a href={event.url} target="_blank" rel="noreferrer"><span className="st-event-main"><b>{event.title}</b><span className="st-event-meta">{event.startsOn ?? 'Date unknown'} · {event.city ?? 'Place unknown'} · {event.sources[0]?.host ?? 'source'}</span></span><ExternalLink size={13} aria-hidden="true" /></a></li>)}</ul>
    </>}
  </>;
}

export function RankedEvents({ ranked, selectedId, onSelect, working, budget }: { ranked: RankedEvent[]; selectedId?: string; onSelect: (id: string) => void; working: boolean; budget: number | null }) {
  const scored = [...ranked].sort((a, b) => (b.opportunity.fit ?? -1) - (a.opportunity.fit ?? -1));
  if (!scored.length) return <Empty working={working} text="Atlas scores each event against your brief: audience, dates, place and what sponsoring costs." />;
  return <>
    <p className="st-muted">Highest fit first. Fit is 0–100 against your brief{budget ? `; prices are compared with your $${budget.toLocaleString()} budget only when the organizer publishes them` : ''}. Open an event for its sources.</p>
    <ul className="st-events">{scored.map((item, index) => <EventRow key={item.opportunity.id} item={item} rank={index + 1} selected={selectedId === item.opportunity.id} onSelect={() => onSelect(item.opportunity.id)} />)}</ul>
  </>;
}

export function Outreach({ approvals, courseMode, working, onDecide, onRevise }: {
  approvals: ApprovalItem[]; courseMode: boolean; working: boolean;
  onDecide: (id: string, decision: 'approved' | 'rejected', note?: string) => Promise<string>;
  onRevise: (id: string, subject: string, body: string) => Promise<unknown>;
}) {
  const pending = approvals.filter(item => item.status === 'pending');
  const decided = approvals.filter(item => item.status !== 'pending');
  if (!approvals.length) return <Empty working={working} text="June finds each organizer’s contact on their own site, then drafts a short sponsorship inquiry. Drafts wait here for you." />;
  return <>
    {courseMode && <p className="st-callout">Course mode is on: approving an email simulates sending it. Nothing leaves this computer.</p>}
    {pending.length > 0 && <h3 className="st-subhead">Waiting for you ({pending.length})</h3>}
    <div className="st-approvals">{pending.map(item => <ApprovalCard key={item.id} approval={item} onDecide={(decision, note) => onDecide(item.id, decision, note)} onRevise={(subject, body) => onRevise(item.id, subject, body)} />)}</div>
    {decided.length > 0 && <details className="st-decided"><summary>Already decided ({decided.length})</summary><div className="st-approvals">{decided.map(item => <ApprovalCard key={item.id} approval={item} onDecide={(decision, note) => onDecide(item.id, decision, note)} onRevise={(subject, body) => onRevise(item.id, subject, body)} />)}</div></details>}
  </>;
}

export function Empty({ working, text }: { working: boolean; text: string }) {
  return <div className="st-empty">{working && <span className="st-dots" aria-hidden="true"><i /><i /><i /></span>}<p>{working ? 'Working on it. ' : ''}{text}</p></div>;
}
