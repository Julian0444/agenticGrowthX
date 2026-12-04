'use client';
import { useState } from 'react';
import type { FeedbackComment } from '@/lib/contracts/materials';
import type { WorkflowView } from '@/lib/materials/next-step';
import { BriefView } from './brief-view';
import { postJson, send } from './request';

// The record behind the Workflow and Review agents: every suggestion with its
// evidence, every instruction version with the controls a person has over it
// (edit, disable, restore, revoke, turn on or off here), and every brief.
// The Next step card drives the usual path; this is for looking back and
// changing course.

export function WorkflowPanel({ projectId, state, comments, courseMode, run }: {
  projectId: string;
  state: WorkflowView;
  comments: FeedbackComment[];
  courseMode: boolean;
  run: (action: () => Promise<unknown>, done: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const instructionAction = (id: string, action: string, done: string, body: Record<string, unknown> = {}) =>
    run(() => send(`/api/workflow/instructions/${encodeURIComponent(id)}/${action}`, postJson(body)), done);
  const briefs = state.briefs.filter(brief => brief.outputStatus !== 'superseded');

  return <section className="tg-materials-list tg-workflow" aria-label="Automation">
    <p className="tg-materials-hint">The Workflow agent suggests a step your team repeats, with two examples from separate campaigns or review rounds. Nothing runs until a person approves it and turns it on.{courseMode ? ' Course mode is on: nothing is sent or published.' : ''}</p>

    <h4>Suggestions</h4>
    {state.patterns.length === 0 ? <p>No suggestions yet.</p> : <ul>{state.patterns.map(pattern => <li key={pattern.id} data-status={pattern.status === 'proposable' ? 'open' : 'unconfirmed'}>
      <b>{pattern.taskType}</b> <span>{pattern.status === 'proposable' ? 'Enough evidence to approve' : 'Unconfirmed'} · {pattern.reason}</span>
      <p>{pattern.instructionText}</p>
      <ul className="tg-materials-quotes">{pattern.examples.map(example => <li key={example.commentId}>{example.campaignLabel ?? 'This campaign'}, round {example.reviewRound}: “{example.excerpt}”</li>)}</ul>
    </li>)}</ul>}

    <h4>Instructions</h4>
    {state.instructions.length === 0 ? <p>No approved instructions.</p> : <ul>{state.instructions.map(item => <li key={item.id} data-status={item.status === 'approved' ? 'decided' : item.status === 'proposed' ? 'open' : 'unconfirmed'}>
      <b>Version {item.version}</b> <span>{item.status}{item.enabledHere ? ' · on for this project' : ''}</span>
      {editing?.id === item.id
        ? <form className="tg-materials-settle" onSubmit={event => { event.preventDefault(); void instructionAction(item.id, 'edit', 'Saved as a new version.', { text: editing.text }).then(() => setEditing(null)); }}>
            <textarea value={editing.text} onChange={event => setEditing({ id: item.id, text: event.target.value })} aria-label="Instruction text" rows={3} maxLength={1500} />
            <button type="submit" className="tg-primary">Save as new version</button>
            <button type="button" className="tg-secondary" onClick={() => setEditing(null)}>Cancel</button>
          </form>
        : <p>{item.text}</p>}
      <div className="tg-workflow-actions">
        {item.status === 'proposed' && <button type="button" className="tg-primary" onClick={() => void instructionAction(item.id, 'approve', 'Approved.')}>Approve</button>}
        {item.status === 'approved' && !item.enabledHere && <button type="button" className="tg-secondary" onClick={() => void instructionAction(item.id, 'enable', 'Turned on for this project.', { projectId })}>Turn on here</button>}
        {item.status === 'approved' && item.enabledHere && <button type="button" className="tg-secondary" onClick={() => void instructionAction(item.id, 'withdraw', 'Turned off for this project.', { projectId })}>Turn off here</button>}
        {item.status === 'approved' && <button type="button" className="tg-secondary" onClick={() => void instructionAction(item.id, 'disable', 'Disabled.')}>Disable</button>}
        {item.status === 'disabled' && <button type="button" className="tg-secondary" onClick={() => void instructionAction(item.id, 'restore', 'Restored.')}>Restore</button>}
        {(item.status === 'approved' || item.status === 'disabled') && <button type="button" className="tg-secondary" onClick={() => void instructionAction(item.id, 'revoke', 'Revoked.')}>Revoke</button>}
        {item.status !== 'revoked' && editing?.id !== item.id && <button type="button" className="tg-secondary" onClick={() => setEditing({ id: item.id, text: item.text })}>Edit</button>}
      </div>
    </li>)}</ul>}

    <h4>Revision briefs</h4>
    {briefs.length === 0 ? <p>No revision brief yet.</p> : <ul>{briefs.map(brief => <li key={brief.id}><BriefView brief={brief} comments={comments} /></li>)}</ul>}

    <h4>Runs</h4>
    {state.runs.length === 0 ? <p>No runs yet.</p> : <ul>{state.runs.slice(0, 8).map(item => <li key={item.id} className="tg-workflow-run" data-status={item.status}>{item.kind === 'analyze' ? 'Analysis' : 'Revision brief'}: {item.status}{item.detail ? ` — ${item.detail}` : ''}</li>)}</ul>}
  </section>;
}
