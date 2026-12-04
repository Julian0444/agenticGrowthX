'use client';
import { useState, type FormEvent } from 'react';
import { ArrowLeft, Check, Pause, Play, Plus, RotateCcw, Trash2 } from 'lucide-react';
import type { CreateProjectRequest, PlaybookKind, ProjectSummary } from '@/lib/contracts/project';
import type { ProjectControl } from './use-projects';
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

type Confirm = { message: string; action: string; run: () => Promise<string> } | null;

/** One project: edit it, move it to any stage, stop or resume its agents, start over, or delete it. */
function ProjectManager({ summary, focused, onBack, onFocus, onUpdate, onControl, onDelete }: {
  summary: ProjectSummary; focused: boolean; onBack: () => void; onFocus: () => void;
  onUpdate: (body: { goal?: string; budget?: { amount: number | null; currency: string } }) => Promise<void>;
  onControl: (action: ProjectControl, stage?: string) => Promise<number>; onDelete: () => Promise<void>;
}) {
  const project = summary.project;
  const [goal, setGoal] = useState(project.goal);
  const [amount, setAmount] = useState(project.budget.amount == null ? '' : String(project.budget.amount));
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [confirm, setConfirm] = useState<Confirm>(null);
  const paused = project.status === 'paused';
  const current = summary.stages[summary.stageIndex];
  async function act(run: () => Promise<string>) {
    setBusy(true); setStatus(''); setConfirm(null);
    try { setStatus(await run()); } catch (caught) { setStatus(caught instanceof Error ? caught.message : 'That did not work.'); } finally { setBusy(false); }
  }
  const cancelled = (count: number) => count ? ` ${count} unfinished agent task${count === 1 ? ' was' : 's were'} cancelled.` : '';
  const dirty = goal.trim() !== project.goal || amount !== (project.budget.amount == null ? '' : String(project.budget.amount));
  return <div className="tg-project-manage">
    <button type="button" className="tg-link-button" onClick={onBack}><ArrowLeft size={14} aria-hidden="true" />All projects</button>
    <div className="tg-project-manage-head">
      <span className={`tg-kind tg-kind-${summary.kind}`}><i />{projectKindLabel(summary.kind)}</span>
      <span className="tg-project-status" data-status={project.status}>{paused ? 'Agents stopped' : project.status === 'active' ? 'Agents working in this stage' : project.status}</span>
    </div>
    <h3>{project.goal}</h3>

    <section aria-label="Stages"><h4>Stage</h4><p className="tg-muted">Jump to any stage, forward or back. Unfinished agent work is cancelled and the Lead starts that stage.</p>
      <ol className="tg-stage-picker">{summary.stages.map((stage, index) => <li key={stage.id}>
        <button type="button" disabled={busy || (stage.id === current?.id && !paused)} aria-current={stage.id === current?.id ? 'step' : undefined}
          onClick={() => setConfirm({ message: stage.id === current?.id ? `Restart the ${stage.name} stage?` : `Move the project to ${stage.name}?`, action: stage.id === current?.id ? 'Restart stage' : `Move to ${stage.name}`, run: async () => `Moved to ${stage.name}.${cancelled(await onControl('move', stage.id))} The Lead is starting it.` })}>
          <span>{index + 1}</span>{stage.name}{stage.id === current?.id && <small>Current</small>}
        </button></li>)}</ol>
    </section>

    <section aria-label="Agents"><h4>Agents</h4><div className="tg-project-buttons">
      {paused
        ? <button type="button" className="tg-primary" disabled={busy} onClick={() => act(async () => `Resumed in ${current?.name}.${cancelled(await onControl('resume'))}`)}><Play size={14} aria-hidden="true" />Resume</button>
        : <button type="button" className="tg-secondary" disabled={busy} onClick={() => act(async () => `Agents stopped.${cancelled(await onControl('pause'))} Nothing runs for this project until you resume it.`)}><Pause size={14} aria-hidden="true" />Stop agents</button>}
      <button type="button" className="tg-secondary" disabled={busy} onClick={() => setConfirm({ message: `Start over from ${summary.stages[0]?.name}? Saved events, contacts and drafts stay in your plan.`, action: 'Start over', run: async () => `Started over.${cancelled(await onControl('restart'))}` })}><RotateCcw size={14} aria-hidden="true" />Start over</button>
    </div></section>

    <section aria-label="Edit project"><h4>Goal and budget</h4>
      <label className="tg-project-field">Goal<textarea value={goal} rows={2} maxLength={1200} onChange={event => setGoal(event.target.value)} /></label>
      <label className="tg-project-field">Budget (USD)<input inputMode="numeric" value={amount} placeholder="Not decided" onChange={event => setAmount(event.target.value.replace(/[^\d.]/g, ''))} /></label>
      <button type="button" className="tg-secondary" disabled={busy || !dirty || goal.trim().length < 3} onClick={() => act(async () => { await onUpdate({ goal: goal.trim(), budget: { amount: amount ? Number(amount) : null, currency: project.budget.currency || 'USD' } }); return 'Saved. The team uses the new goal and budget from its next step.'; })}>Save changes</button>
    </section>

    <div className="tg-project-buttons">
      {!focused && <button type="button" className="tg-secondary" onClick={onFocus}>Focus in the plan</button>}
      <button type="button" className="tg-danger" disabled={busy} onClick={() => setConfirm({ message: 'Delete this project? Its unfinished agent work is cancelled. Events, contacts, emails and posts it produced stay in your plan.', action: 'Delete project', run: async () => { await onDelete(); return 'Deleted.'; } })}><Trash2 size={14} aria-hidden="true" />Delete</button>
    </div>

    {confirm && <div className="tg-confirm" role="alertdialog" aria-label={confirm.action}><p>{confirm.message}</p><div className="tg-project-buttons"><button type="button" className="tg-primary" disabled={busy} onClick={() => act(confirm.run)}>{confirm.action}</button><button type="button" className="tg-secondary" onClick={() => setConfirm(null)}>Cancel</button></div></div>}
    {status && <p className="tg-project-notice" role="status">{status}</p>}
  </div>;
}

/** Every project in the workspace, the focused one first, and a way to start another. */
export function ProjectList({ projects, activeId, onSelect, onCreate, onUpdate, onControl, onDelete }: {
  projects: ProjectSummary[]; activeId: string | null; onSelect: (id: string) => void; onCreate: (input: CreateProjectRequest) => Promise<void>;
  onUpdate?: (id: string, body: { goal?: string; budget?: { amount: number | null; currency: string } }) => Promise<void>;
  onControl?: (id: string, action: ProjectControl, stage?: string) => Promise<number>;
  onDelete?: (id: string) => Promise<void>;
}) {
  const [creating, setCreating] = useState(projects.length === 0);
  const [busy, setBusy] = useState(false);
  const [managing, setManaging] = useState<string | null>(null);
  const managed = projects.find(item => item.project.id === managing);
  if (managed && onUpdate && onControl && onDelete) {
    return <div className="tg-team-panel tg-projects-panel">
      <ProjectManager key={managed.project.id} summary={managed} focused={managed.project.id === activeId} onBack={() => setManaging(null)} onFocus={() => onSelect(managed.project.id)}
        onUpdate={body => onUpdate(managed.project.id, body)} onControl={(action, stage) => onControl(managed.project.id, action, stage)} onDelete={async () => { await onDelete(managed.project.id); setManaging(null); }} />
    </div>;
  }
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
      return <button key={summary.project.id} className="tg-project-row" aria-pressed={summary.project.id === activeId} onClick={() => (onControl ? setManaging(summary.project.id) : onSelect(summary.project.id))}>
        <span className="tg-project-row-top"><span className={`tg-kind tg-kind-${summary.kind}`}><i />{projectKindLabel(summary.kind)}</span>{summary.project.id === activeId && <small>In focus</small>}</span>
        <strong>{summary.project.goal}</strong>
        <StageTrack summary={summary} compact />
        <span className="tg-project-row-meta"><span>{stage?.name} · Stage {summary.stageIndex + 1} of {summary.stages.length}{summary.project.status !== 'active' ? ` · ${summary.project.status}` : ''}</span>{summary.criteria.length > 0 && <span>{met} of {summary.criteria.length} done</span>}</span>
      </button>;
    })}</div>}
  </div>;
}
