'use client';
import { ROLE_ACTIVITY, TEAM_PERSONAS, type AgentActivity, type AgentActivityItem } from '@/lib/contracts/agent-activity';

// The team at a glance: each person, the job they are doing, and what it is
// about. Working agents pulse; a question waiting for you is highlighted.
// Clicking a person opens what they are working on.

type State = 'working' | 'queued' | 'waiting' | 'done' | 'failed' | 'idle';

const subject = (item: AgentActivityItem) => item.opportunityTitle ?? item.projectGoal ?? null;
const ago = (iso: string) => {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  return minutes < 1 ? 'just now' : `${minutes} min ago`;
};

function describe(persona: (typeof TEAM_PERSONAS)[number], activity: AgentActivity): { state: State; item: AgentActivityItem | null; queued: number; line: string } {
  const roles = persona.roles as readonly string[];
  const mine = activity.active.filter(item => roles.includes(item.role));
  const running = mine.find(item => item.status === 'running');
  const queued = mine.filter(item => item.status === 'queued').length;
  const recent = activity.recent.find(item => roles.includes(item.role));
  const item = running ?? mine[0] ?? recent ?? null;
  if (!item) return { state: 'idle', item: null, queued: 0, line: 'Idle' };
  const what = `${ROLE_ACTIVITY[item.role].doing}${subject(item) ? ` · ${subject(item)}` : ''}`;
  if (running) return { state: 'working', item, queued, line: what };
  if (mine.length) return { state: 'queued', item, queued, line: `Up next: ${what}` };
  if (item.status === 'waiting_input') return { state: 'waiting', item, queued: 0, line: `Waiting for your answer · ${ago(item.updatedAt)}` };
  if (item.status === 'failed') return { state: 'failed', item, queued: 0, line: `Stopped with an error · ${ago(item.updatedAt)}` };
  return { state: 'done', item, queued: 0, line: `Done: ${what} · ${ago(item.updatedAt)}` };
}

export function AgentTaskBar({ activity, onOpen }: { activity: AgentActivity; onOpen: (item: AgentActivityItem | null) => void }) {
  return <div className="tg-agent-bar" role="region" aria-label="What your team is doing">
    {TEAM_PERSONAS.map(persona => {
      const { state, item, queued, line } = describe(persona, activity);
      const job = item ? ROLE_ACTIVITY[item.role].job : persona.description;
      return <button key={persona.id} type="button" className="tg-agent-chip" data-state={state} onClick={() => onOpen(item)}
        title={item ? item.objective : `${persona.name} is idle`} aria-label={`${persona.name}, ${job}: ${line}`}>
        <span className="tg-agent-avatar"><img src={persona.photo} alt="" width={30} height={30} /></span>
        <span className="tg-agent-text"><strong>{persona.name}<small>{job}</small></strong><span>{line}</span></span>
        {queued > 0 && <span className="tg-agent-queued">+{queued}</span>}
      </button>;
    })}
  </div>;
}
