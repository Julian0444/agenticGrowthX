'use client';
import { useState, type FormEvent } from 'react';
import { Check, Plus } from 'lucide-react';
import type { CreateProjectRequest, PlaybookKind, ProjectSummary } from '@/lib/contracts/project';
import { StageTrack, projectKindLabel } from './project-stage-bar';
import './projects.css';

const KINDS: Array<{ kind: PlaybookKind; label: string; placeholder: string }> = [
  { kind: 'sponsor', label: 'Sponsor events', placeholder: 'Sponsor 3 AI infrastructure events in SF in Q1' },
  { kind: 'host', label: 'Host my own', placeholder: 'Host a 60-person founder dinner in NYC in March' },
];

function NewProjectForm({ onCreate, onCancel, busy }: { onCreate: (input: CreateProjectRequest) => Promise<void>; onCancel: () => void; busy: boolean }) {
  const [kind, setKind] = useState<PlaybookKind>('sponsor');
  const [goal, setGoal] = useState('');
  const [amount, setAmount] = useState('');
  const [undecided, setUndecided] = useState(false);
  const [error, setError] = useState('');
  const placeholder = KINDS.find(item => item.kind === kind)!.placeholder;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (goal.trim().length < 3) { setError('Describe the project goal in a sentence.'); return; }
    if (!undecided && !amount) { setError('Enter a budget, or mark it as not decided yet.'); return; }
    setError('');
    try { await onCreate({ kind, goal: goal.trim(), budget: { amount: undecided ? null : Number(amount), currency: 'USD' } }); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'The project could not be created.'); }
  }
  return <form className="tg-setup-form tg-project-form" onSubmit={submit} aria-label="New project">
    <fieldset className="tg-goal-fieldset"><legend>What kind of project?</legend><div className="tg-goals">
      {KINDS.map(item => <button key={item.kind} type="button" aria-pressed={kind === item.kind} onClick={() => setKind(item.kind)}>{item.label}</button>)}
    </div></fieldset>
    <label>Goal<textarea rows={2} maxLength={1200} value={goal} placeholder={placeholder} onChange={event => setGoal(event.target.value)} required /></label>
    <div className="tg-form-pair">
      <label>Budget · USD<input type="number" min="0" max="1000000000" step="100" value={undecided ? '' : amount} disabled={undecided} placeholder="e.g. 15000" onChange={event => setAmount(event.target.value)} /></label>
      <label className="tg-check"><input type="checkbox" checked={undecided} onChange={event => setUndecided(event.target.checked)} /><span>Not decided yet</span></label>
    </div>
    {error && <p className="tg-form-error" role="alert">{error}</p>}
    <p className="tg-form-hint"><Check size={12} />Your team starts at Intake. Nothing is sent, booked or paid.</p>
    <div className="tg-project-form-actions">
      <button className="tg-primary" type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create project'}</button>
      <button className="tg-secondary" type="button" onClick={onCancel}>Cancel</button>
    </div>
  </form>;
}

/** Every project in the workspace, the focused one first, and a way to start another. */
export function ProjectList({ projects, activeId, onSelect, onCreate }: {
  projects: ProjectSummary[]; activeId: string | null; onSelect: (id: string) => void; onCreate: (input: CreateProjectRequest) => Promise<void>;
}) {
  const [creating, setCreating] = useState(projects.length === 0);
  const [busy, setBusy] = useState(false);
  async function create(input: CreateProjectRequest) {
    setBusy(true);
    try { await onCreate(input); setCreating(false); } finally { setBusy(false); }
  }
  return <div className="tg-team-panel tg-projects-panel">
    <h2>Your projects.</h2>
    <p className="tg-team-intro">Each project follows a playbook, one stage at a time. Your team works inside the current stage.</p>
    {creating
      ? <NewProjectForm onCreate={create} onCancel={() => setCreating(false)} busy={busy} />
      : <button className="tg-primary tg-full tg-new-project" onClick={() => setCreating(true)}>New project<Plus size={15} /></button>}
    {projects.length > 0 && <div className="tg-project-list">{projects.map(summary => {
      const stage = summary.stages[summary.stageIndex];
      const met = summary.criteria.filter(item => item.met).length;
      return <button key={summary.project.id} className="tg-project-row" aria-pressed={summary.project.id === activeId} onClick={() => onSelect(summary.project.id)}>
        <span className="tg-project-row-top"><span className={`tg-kind tg-kind-${summary.kind}`}><i />{projectKindLabel(summary.kind)}</span>{summary.project.id === activeId && <small>In focus</small>}</span>
        <strong>{summary.project.goal}</strong>
        <StageTrack summary={summary} compact />
        <span className="tg-project-row-meta"><span>{stage?.name} · Stage {summary.stageIndex + 1} of {summary.stages.length}{summary.project.status !== 'active' ? ` · ${summary.project.status}` : ''}</span>{summary.criteria.length > 0 && <span>{met} of {summary.criteria.length} done</span>}</span>
      </button>;
    })}</div>}
  </div>;
}
