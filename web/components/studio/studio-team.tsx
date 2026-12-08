'use client';
import type { AgentActivityItem } from '@/lib/contracts/agent-activity';
import { ROLE_ACTIVITY, TEAM_PERSONAS } from '@/lib/contracts/agent-activity';
import type { AgentTimelineEvent } from '@/lib/contracts/agent-workspace';
import { personaFor } from '@/lib/studio/journey';

// The four people on the team, with every agent job they cover, what each is
// doing right now, and a plain-language feed of what happened.

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

// Timeline kinds a person cares about; the rest is bookkeeping.
const NOISE = /^(run\.created|task\.(started|succeeded|lease_expired)|brainbase\.|preview\.)/;

export function StudioTeam({ active, recent, events }: { active: AgentActivityItem[]; recent: AgentActivityItem[]; events: AgentTimelineEvent[] }) {
  const feed = events.filter(event => !NOISE.test(event.kind) && event.message).slice(-40).reverse();
  return <aside className="st-team" aria-label="Your team">
    <h2>Your team</h2>
    <ul className="st-people">{TEAM_PERSONAS.map(persona => {
      const working = active.filter(item => (persona.roles as readonly string[]).includes(item.role));
      const last = recent.find(item => (persona.roles as readonly string[]).includes(item.role));
      return <li key={persona.id} data-working={working.length > 0}>
        <img src={persona.photo} alt="" width={36} height={36} />
        <div>
          <b>{persona.name}<span>{persona.roles.map(role => ROLE_ACTIVITY[role].job).join(' · ')}</span></b>
          <p aria-live="polite">{working.length
            ? <><i className="st-pulse" aria-hidden="true" />{ROLE_ACTIVITY[working[0].role].doing}{working[0].opportunityTitle ? `: ${working[0].opportunityTitle}` : ''}</>
            : last ? `Done: ${ROLE_ACTIVITY[last.role].doing.toLowerCase()}` : 'Waiting for work'}</p>
        </div>
      </li>;
    })}</ul>
    <h3>What happened</h3>
    {feed.length === 0 ? <p className="st-muted">Nothing yet. When the team starts, each step shows up here.</p>
      : <ol className="st-feed">{feed.map(event => <li key={event.id}>
        <time>{time(event.createdAt)}</time>
        <span><b>{event.role === 'system' ? 'GrowthX' : personaFor(event.role).name}</b> {event.message}</span>
      </li>)}</ol>}
  </aside>;
}
