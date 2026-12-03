'use client';
import { useCallback, useEffect, useState } from 'react';
import type { CourseRun, InstructionVersion, RevisionBrief, WorkflowPattern } from '@/lib/contracts/course';

// The Workflow and Review agents' part of the Materials dialog. The Workflow
// agent suggests a repeated step with its evidence; a person approves it,
// enables it for this project, and can edit, disable, restore or revoke it.
// Running it writes a revision brief that the Review agent checks.

interface State {
  patterns: WorkflowPattern[];
  instructions: Array<InstructionVersion & { enabledHere: boolean }>;
  briefs: RevisionBrief[];
  runs: CourseRun[];
  courseMode: boolean;
}

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...init });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : 'The request failed.');
  return data as T;
}
const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const STATUS_LABEL: Record<RevisionBrief['outputStatus'], string> = { in_review: 'In review', PASSED: 'Passed review', needs_human_review: 'Needs a person to review', superseded: 'Superseded' };

export function WorkflowPanel({ projectId }: { projectId: string }) {
  const base = `/api/projects/${encodeURIComponent(projectId)}/workflow`;
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);

  const load = useCallback(() => send<State>(base).then(data => { setState(data); setError(''); }).catch(caught => setError(caught.message)), [base]);
  useEffect(() => { void load(); }, [load]);
  const busy = state?.runs.some(run => run.status === 'queued' || run.status === 'running') ?? false;
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => { void load(); }, 1500);
    return () => clearInterval(timer);
  }, [busy, load]);

  const act = async (action: () => Promise<unknown>) => {
    try { await action(); setError(''); await load(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'The request failed.'); }
  };
  const instructionAction = (id: string, action: string, body: Record<string, unknown> = {}) => act(() => send(`/api/workflow/instructions/${encodeURIComponent(id)}/${action}`, post(body)));

  if (!state) return <section className="tg-materials-list" aria-label="Automation"><h3>Automation</h3><p role="status">{error || 'Loading…'}</p></section>;
  const latestRun = state.runs[0];
  const live = state.instructions.filter(item => item.status !== 'revoked');
  const runnable = live.find(item => item.status === 'approved' && item.enabledHere);

  return <section className="tg-materials-list tg-workflow" aria-label="Automation">
    <h3>Automation <span>feedback → revision brief</span></h3>
    <p className="tg-materials-hint">The Workflow agent looks for a step your team repeats. It needs two examples from separate campaigns or review rounds; with less, the suggestion stays unconfirmed. Nothing runs until a person approves and enables it.{state.courseMode ? ' Course mode is on: nothing is sent or published.' : ''}</p>
    {error && <p className="tg-materials-error" role="alert">{error}</p>}
    <div className="tg-workflow-actions">
      <button type="button" className="tg-secondary" disabled={busy} onClick={() => void act(() => send(`${base}/runs`, post({ kind: 'analyze' })))}>Find repeated steps</button>
      <button type="button" className="tg-primary" disabled={busy || !runnable} onClick={() => runnable && void act(() => send(`${base}/runs`, post({ kind: 'consolidate', instructionVersionId: runnable.id })))}>Write revision brief</button>
    </div>
    {latestRun && <p className="tg-workflow-run" role="status" data-status={latestRun.status}>{latestRun.kind === 'analyze' ? 'Analysis' : 'Revision brief'}: {latestRun.status}{latestRun.detail ? ` — ${latestRun.detail}` : ''}</p>}

    <h4>Suggestions</h4>
    {state.patterns.length === 0 ? <p>No suggestions yet.</p> : <ul>{state.patterns.map(pattern => <li key={pattern.id} data-status={pattern.status === 'proposable' ? 'open' : 'unconfirmed'}>
      <b>{pattern.taskType}</b> <span>{pattern.status === 'proposable' ? 'Enough evidence to approve' : 'Unconfirmed'} · {pattern.reason}</span>
      <p>{pattern.instructionText}</p>
      <ul className="tg-materials-quotes">{pattern.examples.map(example => <li key={example.commentId}>{example.campaignLabel ?? 'This campaign'}, round {example.reviewRound}: “{example.excerpt}”</li>)}</ul>
      {pattern.status === 'proposable' && !state.instructions.some(item => item.history.length && item.text === pattern.instructionText) && <button type="button" className="tg-primary" onClick={() => void act(() => send(`/api/workflow/patterns/${encodeURIComponent(pattern.id)}/approve`, post({})))}>Approve as instruction</button>}
    </li>)}</ul>}

    <h4>Instructions</h4>
    {state.instructions.length === 0 ? <p>No approved instructions.</p> : <ul>{state.instructions.map(item => <li key={item.id} data-status={item.status === 'approved' ? 'decided' : item.status === 'proposed' ? 'open' : 'unconfirmed'}>
      <b>Version {item.version}</b> <span>{item.status}{item.enabledHere ? ' · enabled for this project' : ''}</span>
      {editing?.id === item.id
        ? <form className="tg-materials-settle" onSubmit={event => { event.preventDefault(); void instructionAction(item.id, 'edit', { text: editing.text }).then(() => setEditing(null)); }}>
            <textarea value={editing.text} onChange={event => setEditing({ id: item.id, text: event.target.value })} aria-label="Instruction text" rows={3} maxLength={1500} />
            <button type="submit" className="tg-primary">Save as new version</button>
            <button type="button" className="tg-secondary" onClick={() => setEditing(null)}>Cancel</button>
          </form>
        : <p>{item.text}</p>}
      <div className="tg-workflow-actions">
        {item.status === 'proposed' && <button type="button" className="tg-primary" onClick={() => void instructionAction(item.id, 'approve')}>Approve</button>}
        {item.status === 'approved' && !item.enabledHere && <button type="button" className="tg-primary" onClick={() => void instructionAction(item.id, 'enable', { projectId })}>Enable here</button>}
        {item.status === 'approved' && item.enabledHere && <button type="button" className="tg-secondary" onClick={() => void instructionAction(item.id, 'withdraw', { projectId })}>Withdraw here</button>}
        {item.status === 'approved' && <button type="button" className="tg-secondary" onClick={() => void instructionAction(item.id, 'disable')}>Disable</button>}
        {item.status === 'disabled' && <button type="button" className="tg-secondary" onClick={() => void instructionAction(item.id, 'restore')}>Restore</button>}
        {(item.status === 'approved' || item.status === 'disabled') && <button type="button" className="tg-secondary" onClick={() => void instructionAction(item.id, 'revoke')}>Revoke</button>}
        {item.status !== 'revoked' && editing?.id !== item.id && <button type="button" className="tg-secondary" onClick={() => setEditing({ id: item.id, text: item.text })}>Edit</button>}
      </div>
    </li>)}</ul>}

    <h4>Revision briefs</h4>
    {state.briefs.filter(brief => brief.outputStatus !== 'superseded').length === 0 ? <p>No revision brief yet.</p> : <ul>{state.briefs.filter(brief => brief.outputStatus !== 'superseded').map(brief => <li key={brief.id} className="tg-workflow-brief" data-status={brief.outputStatus === 'PASSED' ? 'decided' : 'open'}>
      <b>{STATUS_LABEL[brief.outputStatus]}</b> <span>attempt {brief.attempt}</span>
      {brief.content.emptyReason && <p>{brief.content.emptyReason}</p>}
      {brief.content.requestedRevisions.length > 0 && <ol>{brief.content.requestedRevisions.map((revision, index) => <li key={index}>{revision.change} <span>({revision.priority} · {revision.commentIds.length} comment{revision.commentIds.length === 1 ? '' : 's'})</span></li>)}</ol>}
      {brief.content.openConflicts.length > 0 && <p><b>Left for the team:</b> {brief.content.openConflicts.map(item => item.summary).join('; ')}</p>}
      {brief.content.openDecisions.length > 0 && <p><b>Open decisions:</b> {brief.content.openDecisions.map(item => item.question).join('; ')}</p>}
      {brief.content.costs.length > 0 && <p><b>Costs:</b> {brief.content.costs.map(cost => `${cost.item}: ${cost.status === 'known' && cost.amount !== null ? `${cost.amount} ${cost.currency ?? ''}`.trim() : 'unknown'}`).join('; ')}</p>}
      {brief.findings.length > 0 && <details><summary>{brief.findings.length} review finding{brief.findings.length === 1 ? '' : 's'}</summary><ul>{brief.findings.map(finding => <li key={finding.id}>[{finding.severity}, {finding.foundBy === 'check' ? 'automated check' : 'Review agent'}] {finding.problem}</li>)}</ul></details>}
    </li>)}</ul>}
  </section>;
}
