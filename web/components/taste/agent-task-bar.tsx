'use client';
import { useEffect, useState } from 'react';
import { ROLE_ACTIVITY, TEAM_PERSONAS, type AgentActivity, type AgentActivityItem } from '@/lib/contracts/agent-activity';

// The team at a glance: each person, the job they are doing, and what it is
// about. Working agents pulse; a question waiting for you is highlighted.
// Clicking a person lists everything they are doing, waiting to do and have
// done, each with the instructions they were given and a link to the work.

type State = 'working' | 'queued' | 'waiting' | 'done' | 'failed' | 'idle';
type Persona = (typeof TEAM_PERSONAS)[number];

const JUST_DONE_MS = 10 * 60_000;
const subject = (item: AgentActivityItem) => item.opportunityTitle ?? item.projectGoal ?? null;
const ago = (iso: string) => {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} h ago` : new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
};
const what = (item: AgentActivityItem) => `${ROLE_ACTIVITY[item.role].doing}${subject(item) ? ` · ${subject(item)}` : ''}`;
const mineOf = (persona: Persona, items: AgentActivityItem[]) => items.filter(item => (persona.roles as readonly string[]).includes(item.role));

function describe(persona: Persona, activity: AgentActivity): { state: State; item: AgentActivityItem | null; queued: number; line: string } {
  const mine = mineOf(persona, activity.active);
  const running = mine.find(item => item.status === 'running');
  const queued = mine.filter(item => item.status === 'queued').length;
  const recent = mineOf(persona, activity.recent).find(item => Date.now() - Date.parse(item.updatedAt) < JUST_DONE_MS || item.status === 'waiting_input');
  const item = running ?? mine[0] ?? recent ?? null;
  if (!item) return { state: 'idle', item: null, queued: 0, line: 'Idle' };
  if (running) return { state: 'working', item, queued, line: what(item) };
  if (mine.length) return { state: 'queued', item, queued, line: `Up next: ${what(item)}` };
  if (item.status === 'waiting_input') return { state: 'waiting', item, queued: 0, line: `Waiting for your answer · ${ago(item.updatedAt)}` };
  if (item.status === 'failed') return { state: 'failed', item, queued: 0, line: `Stopped with an error · ${ago(item.updatedAt)}` };
  return { state: 'done', item, queued: 0, line: `Done: ${what(item)} · ${ago(item.updatedAt)}` };
}

const STATUS_LABEL: Record<string, string> = {
  running: 'Working now', queued: 'Queued', succeeded: 'Done', failed: 'Stopped with an error', waiting_input: 'Waiting for your answer',
  waiting_approval: 'Waiting for approval', cancelled: 'Cancelled',
};

function TaskRow({ item, position, onOpen }: { item: AgentActivityItem; position?: number; onOpen: (item: AgentActivityItem) => void }) {
  return <li className="tg-agent-task" data-status={item.status}>
    <span className="tg-agent-task-icon" aria-hidden="true">{item.status === 'running' ? <span className="tg-spinner" /> : item.status === 'queued' ? position : item.status === 'succeeded' ? '✓' : item.status === 'failed' ? '!' : item.status === 'cancelled' ? '–' : '?'}</span>
    <div>
      <strong>{ROLE_ACTIVITY[item.role].doing}{subject(item) && <span> · {subject(item)}</span>}</strong>
      <small>{ROLE_ACTIVITY[item.role].job} · {STATUS_LABEL[item.status] ?? item.status}{item.status === 'queued' ? '' : ` · ${ago(item.updatedAt)}`}</small>
      <details><summary>Instructions</summary><p>{item.objective}</p></details>
    </div>
    <button type="button" className="tg-link-button" onClick={() => onOpen(item)}>Open</button>
  </li>;
}

function AgentPanel({ persona, activity, onOpen, onClose }: { persona: Persona; activity: AgentActivity; onOpen: (item: AgentActivityItem) => void; onClose: () => void }) {
  const active = mineOf(persona, activity.active);
  const running = active.filter(item => item.status === 'running');
  const queued = active.filter(item => item.status === 'queued');
  const finished = mineOf(persona, activity.recent).slice(0, 12);
  useEffect(() => {
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [onClose]);
  return <div className="tg-agent-panel" role="dialog" aria-label={`${persona.name}'s tasks`}>
    <header><img src={persona.photo} alt="" width={36} height={36} /><div><strong>{persona.name}</strong><small>{persona.roles.map(role => ROLE_ACTIVITY[role].job).join(' · ')}</small></div><button type="button" className="tg-agent-panel-close" aria-label="Close" onClick={onClose}>×</button></header>
    <div className="tg-agent-panel-body">
      <h4>Now</h4>
      {running.length ? <ul>{running.map(item => <TaskRow key={item.taskId} item={item} onOpen={onOpen} />)}</ul> : <p className="tg-muted">Not working on anything right now.</p>}
      {queued.length > 0 && <><h4>Up next ({queued.length})</h4><ul>{queued.map((item, index) => <TaskRow key={item.taskId} item={item} position={index + 1} onOpen={onOpen} />)}</ul><p className="tg-agent-panel-note">The team runs one task at a time, oldest first.</p></>}
      <h4>Recently finished</h4>
      {finished.length ? <ul>{finished.map(item => <TaskRow key={item.taskId} item={item} onOpen={onOpen} />)}</ul> : <p className="tg-muted">Nothing yet.</p>}
    </div>
  </div>;
}

export function AgentTaskBar({ activity, onOpen }: { activity: AgentActivity; onOpen: (item: AgentActivityItem | null) => void }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const open = TEAM_PERSONAS.find(persona => persona.id === openId);
  return <div className="tg-agent-bar-wrap">
    {open && <AgentPanel persona={open} activity={activity} onClose={() => setOpenId(null)} onOpen={item => { setOpenId(null); onOpen(item); }} />}
    <div className="tg-agent-bar" role="region" aria-label="What your team is doing">
      {TEAM_PERSONAS.map(persona => {
        const { state, item, queued, line } = describe(persona, activity);
        const job = item ? ROLE_ACTIVITY[item.role].job : persona.description;
        return <button key={persona.id} type="button" className="tg-agent-chip" data-state={state} aria-expanded={openId === persona.id} onClick={() => setOpenId(openId === persona.id ? null : persona.id)}
          title={item ? item.objective : `${persona.name} is idle`} aria-label={`${persona.name}, ${job}: ${line}. Show tasks.`}>
          <span className="tg-agent-avatar"><img src={persona.photo} alt="" width={30} height={30} /></span>
          <span className="tg-agent-text"><strong>{persona.name}<small>{job}</small></strong><span>{line}</span></span>
          {queued > 0 && <span className="tg-agent-queued" title={`${queued} more task${queued === 1 ? '' : 's'} queued`}>+{queued} queued</span>}
        </button>;
      })}
    </div>
  </div>;
}
