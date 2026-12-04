'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FeedbackComment, ProjectMaterials } from '@/lib/contracts/materials';
import { nextStep, type StepNumber, type WorkflowView } from '@/lib/materials/next-step';
import { AddFeedback } from './add-feedback';
import { NextStepCard } from './next-step-card';
import { postJson, send } from './request';
import { RevisitCard } from './revisit-card';
import { WorkflowPanel } from './workflow-panel';
import './materials.css';

// Feedback → revision brief, as four steps with one clear next step on top.
// People add feedback, approve the repeated step, and settle conflicts and
// decisions; the Workflow agent writes the brief and the Review agent checks
// it. Everything below the card is the full record, folded away.

type WorkflowState = WorkflowView & { courseMode: boolean };

const KIND_LABEL = { past_material: 'Past campaign material', organizer_reply: 'Organizer reply', invitation_draft: 'Invitation draft', note: 'Note' } as const;

export function MaterialsPanel({ projectId }: { projectId: string }) {
  const base = `/api/projects/${encodeURIComponent(projectId)}/materials`;
  const workflowBase = `/api/projects/${encodeURIComponent(projectId)}/workflow`;
  const [materials, setMaterials] = useState<ProjectMaterials | null>(null);
  const [workflow, setWorkflow] = useState<WorkflowState | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [revisit, setRevisit] = useState<StepNumber | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [paste, setPaste] = useState({ kind: 'organizer_reply' as keyof typeof KIND_LABEL, title: '', campaignLabel: '', content: '' });

  const wasBusy = useRef(false);
  const load = useCallback(() => Promise.all([send<{ materials: ProjectMaterials }>(base), send<WorkflowState>(workflowBase)])
    .then(([materialsData, workflowData]) => {
      const nowBusy = workflowData.runs.some(item => item.status === 'queued' || item.status === 'running');
      if (wasBusy.current && !nowBusy) setNotice('The agents finished.');
      wasBusy.current = nowBusy;
      setMaterials(materialsData.materials); setWorkflow(workflowData); setError('');
    })
    .catch(caught => setError(caught instanceof Error ? caught.message : 'The request failed.')), [base, workflowBase]);
  useEffect(() => { void load(); }, [load]);

  const busy = workflow?.runs.some(run => run.status === 'queued' || run.status === 'running') ?? false;
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => { void load(); }, 1500);
    return () => clearInterval(timer);
  }, [busy, load]);

  const run = useCallback(async (action: () => Promise<unknown>, done: string) => {
    try { await action(); await load(); setNotice(done); setError(''); return true; }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'The request failed.'); return false; }
  }, [load]);

  const byRound = useMemo(() => {
    const groups = new Map<string, FeedbackComment[]>();
    for (const comment of materials?.comments ?? []) {
      const key = `${comment.campaignLabel ?? 'This campaign'} · round ${comment.reviewRound} · ${comment.draftLabel}`;
      groups.set(key, [...(groups.get(key) ?? []), comment]);
    }
    return [...groups.entries()];
  }, [materials]);
  const toggle = (id: string) => setSelected(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);

  if (!materials || !workflow) return <div className="tg-materials"><p role="status">{error || 'Loading materials…'}</p></div>;
  const next = nextStep(materials, workflow);
  const openConflicts = materials.conflicts.filter(item => item.status === 'open');
  const openDecisions = materials.decisions.filter(item => item.status === 'open');
  const earlier = materials.comments.filter(item => item.campaignLabel).length;
  const defaultDraft = materials.comments.find(item => !item.campaignLabel)?.draftLabel ?? 'Current draft';
  const cardKey = `${next.step}:${next.action.kind}:${next.action.kind === 'approve_pattern' ? next.action.patternId : ''}`;

  return <div className="tg-materials">
    <div className="tg-materials-heading">
      <h2>Feedback to revision brief.</h2>
      <p>The Workflow agent turns reviewers’ comments into one list of changes, the Review agent checks it, and you decide anything they disagree on.{workflow.courseMode ? ' Course mode is on: nothing is sent.' : ''}</p>
    </div>

    <ol className="tg-steps" aria-label="Steps">{next.steps.map(item => {
      // Any step you have reached can be reopened; later ones are not open yet.
      const reachable = item.status !== 'todo' && next.mode !== 'working';
      const current = revisit === item.number || (revisit === null && item.status === 'now');
      return <li key={item.number} data-status={item.status} data-viewing={current} aria-current={item.status === 'now' ? 'step' : undefined}>
        {reachable
          ? <button type="button" onClick={() => setRevisit(item.status === 'now' ? null : item.number)}><span>{item.status === 'done' ? '✓' : item.number}</span>{item.name}</button>
          : <div><span>{item.number}</span>{item.name}</div>}
      </li>;
    })}</ol>

    {error && <p className="tg-materials-error" role="alert">{error}</p>}
    {notice && !error && <p className="tg-materials-notice" role="status">{notice}</p>}

    {revisit !== null && next.mode !== 'working'
      ? <RevisitCard step={revisit} materials={materials} workflow={workflow} projectId={projectId} run={run} onBack={() => setRevisit(null)} onShowHistory={() => { setRevisit(null); setHistoryOpen(true); }} />
      : <NextStepCard key={cardKey} next={next} materials={materials} workflow={workflow} projectId={projectId} run={run} onAddFeedback={() => setRevisit(1)} />}

    <div className="tg-materials-record">
      <details>
        <summary>Feedback <span>{materials.comments.length} comments · {earlier} from earlier campaigns</span></summary>
        {next.action.kind !== 'add_feedback' && <AddFeedback base={base} defaultDraft={defaultDraft} onDone={async () => undefined} run={run} />}
        <section aria-label="Feedback comments" className="tg-materials-list">
          {byRound.length === 0 ? <p>No feedback comments yet.</p> : byRound.map(([group, comments]) => <div key={group} className="tg-materials-group">
            <h4>{group}</h4>
            <ul>{comments.map(comment => <li key={comment.id}><label><input type="checkbox" checked={selected.includes(comment.id)} onChange={() => toggle(comment.id)} aria-label={`Select comment by ${comment.author}`} /><span><b>{comment.author}</b> {comment.body}</span></label></li>)}</ul>
          </div>)}
          {materials.comments.length > 0 && <FlagForm count={selected.length}
            onConflict={summary => run(() => send(`${base}/conflicts`, postJson({ commentIds: selected, summary })), 'Conflict recorded.').then(() => setSelected([]))}
            onDecision={question => run(() => send(`${base}/decisions`, postJson({ commentIds: selected, question })), 'Open decision recorded.').then(() => setSelected([]))} />}
        </section>
      </details>

      <details>
        <summary>Conflicts and decisions <span>{openConflicts.length + openDecisions.length} open</span></summary>
        <section aria-label="Conflicts" className="tg-materials-list">
          <h4>Conflicts</h4>
          {materials.conflicts.length === 0 ? <p>No conflicts recorded.</p> : <ul>{materials.conflicts.map(conflict => <li key={conflict.id} data-status={conflict.status}>
            <b>{conflict.summary}</b>
            <ul className="tg-materials-quotes">{conflict.commentIds.map(id => { const comment = materials.comments.find(item => item.id === id); return <li key={id}>{comment ? `${comment.author}: “${comment.body}”` : id}</li>; })}</ul>
            {conflict.status === 'resolved' ? <p>Resolved by a person: {conflict.resolution}</p> : <SettleForm label="Resolution" button="Resolve conflict" onSubmit={resolution => run(() => send(`/api/materials/conflicts/${encodeURIComponent(conflict.id)}/resolve`, postJson({ resolution })), 'Conflict resolved.')} />}
          </li>)}</ul>}
        </section>
        <section aria-label="Open decisions" className="tg-materials-list">
          <h4>Decisions</h4>
          {materials.decisions.length === 0 ? <p>No open decisions.</p> : <ul>{materials.decisions.map(decision => <li key={decision.id} data-status={decision.status}>
            <b>{decision.question}</b>
            {decision.status === 'decided' ? <p>Decided by a person: {decision.decision}</p> : <SettleForm label="Decision" button="Record decision" onSubmit={value => run(() => send(`/api/materials/decisions/${encodeURIComponent(decision.id)}/decide`, postJson({ decision: value })), 'Decision recorded.')} />}
          </li>)}</ul>}
        </section>
      </details>

      <details>
        <summary>Sources <span>{materials.sources.length} saved</span></summary>
        <section aria-label="Sources" className="tg-materials-list">
          {materials.sources.length === 0 ? <p>No materials yet.</p> : <ul>{materials.sources.map(source => <li key={source.id}><b>{source.title}</b> <span>{KIND_LABEL[source.kind]}{source.campaignLabel ? ` · ${source.campaignLabel}` : ''} · {source.format}</span></li>)}</ul>}
          <form className="tg-materials-paste" onSubmit={event => { event.preventDefault(); void run(() => send(base, postJson(paste)), 'Saved the pasted text.').then(ok => { if (ok) setPaste(current => ({ ...current, title: '', content: '' })); }); }}>
            <h4>Paste a document</h4>
            <label>Kind<select value={paste.kind} onChange={event => setPaste({ ...paste, kind: event.target.value as keyof typeof KIND_LABEL })}>{(Object.keys(KIND_LABEL) as Array<keyof typeof KIND_LABEL>).map(kind => <option key={kind} value={kind}>{KIND_LABEL[kind]}</option>)}</select></label>
            <label>Title<input value={paste.title} onChange={event => setPaste({ ...paste, title: event.target.value })} required maxLength={200} /></label>
            <label>Earlier campaign (optional)<input value={paste.campaignLabel} onChange={event => setPaste({ ...paste, campaignLabel: event.target.value })} maxLength={120} /></label>
            <label>Text<textarea value={paste.content} onChange={event => setPaste({ ...paste, content: event.target.value })} required rows={4} /></label>
            <button type="submit" className="tg-secondary">Save text</button>
          </form>
        </section>
      </details>

      <details open={historyOpen} onToggle={event => setHistoryOpen(event.currentTarget.open)}>
        <summary>Instructions and history <span>{workflow.instructions.filter(item => item.status === 'approved').length} approved · {workflow.runs.length} runs</span></summary>
        <WorkflowPanel projectId={projectId} state={workflow} comments={materials.comments} courseMode={workflow.courseMode} run={run} />
      </details>
    </div>
  </div>;
}

function FlagForm({ count, onConflict, onDecision }: { count: number; onConflict: (summary: string) => Promise<unknown>; onDecision: (question: string) => Promise<unknown> }) {
  const [textValue, setText] = useState('');
  return <div className="tg-materials-flag">
    <input value={textValue} onChange={event => setText(event.target.value)} placeholder={count ? `About the ${count} selected comment${count === 1 ? '' : 's'}…` : 'Select comments above to flag a conflict or an open question'} aria-label="Conflict summary or decision question" maxLength={600} />
    <button type="button" className="tg-secondary" disabled={count < 2 || !textValue.trim()} onClick={() => void onConflict(textValue).then(() => setText(''))}>Flag conflict</button>
    <button type="button" className="tg-secondary" disabled={count < 1 || !textValue.trim()} onClick={() => void onDecision(textValue).then(() => setText(''))}>Add open decision</button>
  </div>;
}

function SettleForm({ label, button, onSubmit }: { label: string; button: string; onSubmit: (value: string) => Promise<unknown> }) {
  const [value, setValue] = useState('');
  return <form className="tg-materials-settle" onSubmit={event => { event.preventDefault(); void onSubmit(value).then(() => setValue('')); }}>
    <input value={value} onChange={event => setValue(event.target.value)} aria-label={label} placeholder={label} required maxLength={1000} />
    <button type="submit" className="tg-secondary">{button}</button>
  </form>;
}
