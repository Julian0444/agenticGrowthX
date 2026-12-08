'use client';
import { useState } from 'react';
import { ExternalLink } from 'lucide-react';
import type { ApprovalItem } from '@/components/approvals/use-approvals';
import { ApprovalCard } from '@/components/approvals/approval-card';
import type { WorkspaceOpportunity } from '@/lib/contracts/agent-workspace';
import type { DiscoveredEventView } from '@/lib/contracts/discovery';
import type { ThreadView } from '@/lib/contracts/outreach';
import type { EventFacts } from '@/lib/events/event-facts';
import type { MatchScore } from '@/lib/events/keyword-match';

// What each journey step shows. Every fact carries its source, and anything
// the agents could not confirm says "unknown" instead of a guess.

export interface RankedEvent { opportunity: WorkspaceOpportunity; facts: EventFacts; match?: MatchScore; stated?: string[] }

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
        {item.stated?.length ? <span className="st-tag is-stated" title="The organizer stated a price in a reply">Price stated</span> : null}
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
      <div><dt>Sponsorship price</dt><dd>{item.stated?.length ? <>{item.stated.join(' · ')} <span className="st-muted">(stated by the organizer in a reply, not confirmed)</span></> : facts.price ?? (facts.sponsorTiers.length ? facts.sponsorTiers.join(' · ') : 'Unknown: not published. Ask the organizer.')}</dd></div>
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

type Decide = (id: string, decision: 'approved' | 'rejected', note?: string) => Promise<string>;
type Revise = (id: string, subject: string, body: string) => Promise<unknown>;

const REPLY_LABEL: Record<string, string> = { pricing: 'Pricing', interested: 'Interested', decline: 'Declined', out_of_office: 'Out of office', unsubscribe: 'Unsubscribe', unclear: 'Unclear' };
const REPLY_CHOICES: Array<{ kind: string; label: string }> = [
  { kind: 'pricing', label: 'Sends pricing' }, { kind: 'interested', label: 'Wants a call' }, { kind: 'decline', label: 'Says no' }, { kind: 'unsubscribe', label: 'Asks to unsubscribe' },
];

function Cards({ items, onDecide, onRevise }: { items: ApprovalItem[]; onDecide: Decide; onRevise: Revise }) {
  return <div className="st-approvals">{items.map(item => <ApprovalCard key={item.id} approval={item} onDecide={(decision, note) => onDecide(item.id, decision, note)} onRevise={(subject, body) => onRevise(item.id, subject, body)} />)}</div>;
}

export function Outreach({ approvals, threads, courseMode, working, onDecide, onRevise, onSimulateReply }: {
  approvals: ApprovalItem[]; threads: ThreadView[]; courseMode: boolean; working: boolean;
  onDecide: Decide; onRevise: Revise; onSimulateReply: (approvalId: string, kind: string) => Promise<void>;
}) {
  const emails = approvals.filter(item => item.kind === 'send_email');
  const pending = emails.filter(item => item.status === 'pending');
  const sent = emails.filter(item => item.status === 'executed');
  const other = emails.filter(item => item.status !== 'pending' && item.status !== 'executed' && item.status !== 'superseded');
  if (!emails.length) return <Empty working={working} text="June finds each organizer’s contact on their own site, then drafts a short sponsorship inquiry. Drafts wait here for you." />;
  return <>
    {courseMode && <p className="st-callout">Course mode is on: approving an email simulates sending it, and organizer replies are simulated too. Nothing leaves this computer.</p>}
    {pending.length > 0 && <><h3 className="st-subhead">Waiting for you ({pending.length})</h3><Cards items={pending} onDecide={onDecide} onRevise={onRevise} /></>}
    {sent.length > 0 && <><h3 className="st-subhead">Sent ({sent.length}{courseMode ? ', simulated' : ''})</h3>
      <div className="st-sent">{sent.map(item => <SentEmail key={item.id} approval={item} thread={threads.find(thread => thread.messages.some(message => message.id === item.payload.messageId))} courseMode={courseMode} onSimulateReply={kind => onSimulateReply(item.id, kind)} />)}</div></>}
    {other.length > 0 && <details className="st-decided"><summary>Rejected or not sent ({other.length})</summary><Cards items={other} onDecide={onDecide} onRevise={onRevise} /></details>}
  </>;
}

function SentEmail({ approval, thread, courseMode, onSimulateReply }: { approval: ApprovalItem; thread?: ThreadView; courseMode: boolean; onSimulateReply: (kind: string) => Promise<void> }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const replies = thread?.messages.filter(message => message.direction === 'inbound') ?? [];
  const subject = String(approval.payload.subject ?? approval.summary);
  async function reply(kind: string) {
    setBusy(kind); setError('');
    try { await onSimulateReply(kind); } catch (caught) { setError(caught instanceof Error ? caught.message : 'The reply could not be simulated.'); } finally { setBusy(''); }
  }
  return <article className="st-sent-card">
    <header><b>{subject}</b><span>to {approval.recipient ?? thread?.address ?? 'the organizer'}{approval.execution?.simulated ? ' · simulated send' : ''}</span></header>
    {replies.map(message => <div key={message.id} className="st-reply">
      <p className="st-reply-head"><span className="st-tag" data-label={message.label ?? 'none'}>{message.label ? REPLY_LABEL[message.label] ?? message.label : 'Reply'}</span>Organizer replied{message.simulated ? ' (simulated)' : ''}</p>
      <blockquote>{message.body}</blockquote>
    </div>)}
    {thread && thread.terms.length > 0 && <div className="st-terms"><b>June read these terms from the reply</b> (stated by the organizer, not confirmed):
      <ul>{thread.terms.map(term => <li key={`${term.field}:${term.value}`}><span>{term.field}</span> {term.value}</li>)}</ul></div>}
    {replies.length > 0 && thread && !thread.terms.length && replies.some(message => message.label === 'pricing') && <p className="st-muted st-reading"><span className="st-dots" aria-hidden="true"><i /><i /><i /></span>June is reading the reply…</p>}
    {courseMode && replies.length === 0 && <div className="st-simulate"><span>Simulate the organizer’s reply:</span>
      {REPLY_CHOICES.map(choice => <button key={choice.kind} type="button" className="st-reset" disabled={Boolean(busy)} onClick={() => void reply(choice.kind)}>{busy === choice.kind ? 'Sending…' : choice.label}</button>)}
    </div>}
    {error && <p className="st-error" role="alert">{error}</p>}
  </article>;
}

export function Promotion({ approvals, working, onDecide, onRevise }: { approvals: ApprovalItem[]; working: boolean; onDecide: Decide; onRevise: Revise }) {
  // In calendar order: the first post to go out comes first.
  const when = (item: ApprovalItem) => item.scheduledFor ?? item.createdAt;
  const posts = approvals.filter(item => item.kind !== 'send_email').sort((a, b) => when(a).localeCompare(when(b)));
  const pending = posts.filter(item => item.status === 'pending');
  const [approving, setApproving] = useState(false);
  const [error, setError] = useState('');
  async function approveAll() {
    setApproving(true); setError('');
    try { for (const item of pending) await onDecide(item.id, 'approved', 'Approved with the rest of the promotion.'); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'Some posts could not be approved.'); }
    finally { setApproving(false); }
  }
  const decided = posts.filter(item => item.status !== 'pending' && item.status !== 'superseded');
  if (!posts.length) return <Empty working={working} text="Ari plans the promotion of your sponsorship: which channels, when, and one short post for each. Each post follows the revision brief and states only confirmed facts. Posts wait here for your OK." />;
  return <>
    <p className="st-callout">Each post follows the revision brief and states only the organizer’s confirmed date and place. Approving one marks it ready to publish; in course mode nothing is posted.</p>
    {pending.length > 0 && <>
      <div className="st-subhead-row"><h3 className="st-subhead">Waiting for you ({pending.length})</h3>
        {pending.length > 1 && <button type="button" className="st-primary" disabled={approving} onClick={() => void approveAll()}>{approving ? 'Approving…' : `Approve all ${pending.length} posts`}</button>}</div>
      {error && <p className="st-error" role="alert">{error}</p>}
      <Cards items={pending} onDecide={onDecide} onRevise={onRevise} />
    </>}
    {decided.length > 0 && <details className="st-decided" open={!pending.length}><summary>Decided ({decided.length})</summary><Cards items={decided} onDecide={onDecide} onRevise={onRevise} /></details>}
  </>;
}

export function Empty({ working, text }: { working: boolean; text: string }) {
  return <div className="st-empty">{working && <span className="st-dots" aria-hidden="true"><i /><i /><i /></span>}<p>{working ? 'Working on it. ' : ''}{text}</p></div>;
}
