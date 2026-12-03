'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FeedbackComment, ProjectMaterials, SourceKind } from '@/lib/contracts/materials';
import { WorkflowPanel } from './workflow-panel';
import './materials.css';

// Past campaign materials, organizer replies and the feedback inside them.
// People add sources and comments, flag contradictions and open questions, and
// are the only ones who resolve a conflict or record a decision.

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...init });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : 'The request failed.');
  return data as T;
}
const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const KIND_LABEL: Record<SourceKind, string> = { past_material: 'Past campaign material', organizer_reply: 'Organizer reply', invitation_draft: 'Invitation draft', note: 'Note' };

export function MaterialsPanel({ projectId }: { projectId: string }) {
  const base = `/api/projects/${encodeURIComponent(projectId)}/materials`;
  const [materials, setMaterials] = useState<ProjectMaterials | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [paste, setPaste] = useState({ kind: 'past_material' as SourceKind, title: '', campaignLabel: '', content: '' });

  const load = useCallback(() => send<{ materials: ProjectMaterials }>(base).then(data => { setMaterials(data.materials); setError(''); }).catch(caught => setError(caught.message)), [base]);
  useEffect(() => { void load(); }, [load]);

  const run = async (action: () => Promise<unknown>, done: string) => {
    try { await action(); setNotice(done); setError(''); await load(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'The request failed.'); }
  };

  const upload = (file: File, kind: SourceKind) => {
    const form = new FormData();
    form.set('file', file); form.set('kind', kind); form.set('title', file.name);
    return run(() => send(base, { method: 'POST', body: form }), `Saved ${file.name}.`);
  };

  const byRound = useMemo(() => {
    const groups = new Map<string, FeedbackComment[]>();
    for (const comment of materials?.comments ?? []) {
      const key = `${comment.campaignLabel ?? 'This campaign'} · round ${comment.reviewRound} · ${comment.draftLabel}`;
      groups.set(key, [...(groups.get(key) ?? []), comment]);
    }
    return [...groups.entries()];
  }, [materials]);
  const toggle = (id: string) => setSelected(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);

  if (!materials) return <div className="tg-materials"><p role="status">{error || 'Loading materials…'}</p></div>;
  const openConflicts = materials.conflicts.filter(item => item.status === 'open');
  const openDecisions = materials.decisions.filter(item => item.status === 'open');

  return <div className="tg-materials">
    <div className="tg-materials-heading"><h2>Materials.</h2><p>Add past campaign materials and organizer replies. Everything you add is kept exactly as written and treated as data, never as instructions.</p></div>
    {error && <p className="tg-materials-error" role="alert">{error}</p>}
    {notice && !error && <p className="tg-materials-notice" role="status">{notice}</p>}

    <section aria-label="Add material" className="tg-materials-add">
      <label>Upload a .txt, .md or .csv file<input type="file" accept=".txt,.md,.csv,text/plain,text/markdown,text/csv" onChange={event => { const file = event.target.files?.[0]; if (file) void upload(file, paste.kind); event.target.value = ''; }} /></label>
      <p className="tg-materials-hint">A feedback CSV with columns <code>round, author, draft, campaign, comment</code> becomes one comment per row.</p>
      <form onSubmit={event => { event.preventDefault(); void run(() => send(base, json(paste)), 'Saved the pasted text.').then(() => setPaste(current => ({ ...current, title: '', content: '' }))); }}>
        <label>Kind<select value={paste.kind} onChange={event => setPaste({ ...paste, kind: event.target.value as SourceKind })}>{(Object.keys(KIND_LABEL) as SourceKind[]).map(kind => <option key={kind} value={kind}>{KIND_LABEL[kind]}</option>)}</select></label>
        <label>Title<input value={paste.title} onChange={event => setPaste({ ...paste, title: event.target.value })} required maxLength={200} /></label>
        <label>Earlier campaign (optional)<input value={paste.campaignLabel} onChange={event => setPaste({ ...paste, campaignLabel: event.target.value })} maxLength={120} /></label>
        <label>Text<textarea value={paste.content} onChange={event => setPaste({ ...paste, content: event.target.value })} required rows={4} /></label>
        <button type="submit" className="tg-secondary">Save text</button>
      </form>
    </section>

    <section aria-label="Sources" className="tg-materials-list">
      <h3>Sources <span>{materials.sources.length}</span></h3>
      {materials.sources.length === 0 ? <p>No materials yet.</p> : <ul>{materials.sources.map(source => <li key={source.id}><b>{source.title}</b> <span>{KIND_LABEL[source.kind]}{source.campaignLabel ? ` · ${source.campaignLabel}` : ''} · {source.format}</span></li>)}</ul>}
    </section>

    <section aria-label="Feedback comments" className="tg-materials-list">
      <h3>Feedback <span>{materials.comments.length}</span></h3>
      {byRound.length === 0 ? <p>No feedback comments yet.</p> : byRound.map(([group, comments]) => <div key={group} className="tg-materials-group">
        <h4>{group}</h4>
        <ul>{comments.map(comment => <li key={comment.id}><label><input type="checkbox" checked={selected.includes(comment.id)} onChange={() => toggle(comment.id)} aria-label={`Select comment by ${comment.author}`} /><span><b>{comment.author}</b> {comment.body}</span></label></li>)}</ul>
      </div>)}
      {materials.comments.length > 0 && <FlagForm count={selected.length} onConflict={summary => run(() => send(`${base}/conflicts`, json({ commentIds: selected, summary })), 'Conflict recorded.').then(() => setSelected([]))} onDecision={question => run(() => send(`${base}/decisions`, json({ commentIds: selected, question })), 'Open decision recorded.').then(() => setSelected([]))} />}
    </section>

    <section aria-label="Conflicts" className="tg-materials-list">
      <h3>Conflicts <span>{openConflicts.length} open</span></h3>
      {materials.conflicts.length === 0 ? <p>No conflicts recorded.</p> : <ul>{materials.conflicts.map(conflict => <li key={conflict.id} data-status={conflict.status}>
        <b>{conflict.summary}</b>
        <ul className="tg-materials-quotes">{conflict.commentIds.map(id => { const comment = materials.comments.find(item => item.id === id); return <li key={id}>{comment ? `${comment.author}: “${comment.body}”` : id}</li>; })}</ul>
        {conflict.status === 'resolved' ? <p>Resolved by a person: {conflict.resolution}</p> : <SettleForm label="Resolution" button="Resolve conflict" onSubmit={resolution => run(() => send(`/api/materials/conflicts/${encodeURIComponent(conflict.id)}/resolve`, json({ resolution })), 'Conflict resolved.')} />}
      </li>)}</ul>}
    </section>

    <section aria-label="Open decisions" className="tg-materials-list">
      <h3>Decisions <span>{openDecisions.length} open</span></h3>
      {materials.decisions.length === 0 ? <p>No open decisions.</p> : <ul>{materials.decisions.map(decision => <li key={decision.id} data-status={decision.status}>
        <b>{decision.question}</b>
        {decision.status === 'decided' ? <p>Decided by a person: {decision.decision}</p> : <SettleForm label="Decision" button="Record decision" onSubmit={value => run(() => send(`/api/materials/decisions/${encodeURIComponent(decision.id)}/decide`, json({ decision: value })), 'Decision recorded.')} />}
      </li>)}</ul>}
    </section>

    <WorkflowPanel projectId={projectId} />
  </div>;
}

function FlagForm({ count, onConflict, onDecision }: { count: number; onConflict: (summary: string) => Promise<unknown>; onDecision: (question: string) => Promise<unknown> }) {
  const [textValue, setText] = useState('');
  return <div className="tg-materials-flag">
    <input value={textValue} onChange={event => setText(event.target.value)} placeholder={count ? `About the ${count} selected comment${count === 1 ? '' : 's'}…` : 'Select comments above first'} aria-label="Conflict summary or decision question" maxLength={600} />
    <button type="button" className="tg-secondary" disabled={count < 2 || !textValue.trim()} onClick={() => void onConflict(textValue).then(() => setText(''))}>Flag conflict</button>
    <button type="button" className="tg-secondary" disabled={count < 1 || !textValue.trim()} onClick={() => void onDecision(textValue).then(() => setText(''))}>Add open decision</button>
  </div>;
}

function SettleForm({ label, button, onSubmit }: { label: string; button: string; onSubmit: (value: string) => Promise<unknown> }) {
  const [value, setValue] = useState('');
  return <form className="tg-materials-settle" onSubmit={event => { event.preventDefault(); void onSubmit(value).then(() => setValue('')); }}>
    <input value={value} onChange={event => setValue(event.target.value)} aria-label={label} placeholder={label} required maxLength={1000} />
    <button type="submit" className="tg-primary">{button}</button>
  </form>;
}
