'use client';
import { useState } from 'react';
import type { ProjectMaterials } from '@/lib/contracts/materials';
import type { NextStep, WorkflowView } from '@/lib/materials/next-step';
import { AddFeedback, type UploadReceipt } from './add-feedback';
import { BriefView } from './brief-view';
import { postJson, send } from './request';

// The one thing to do now in the feedback → revision brief flow, with its
// evidence and a single main button. Decisions stay with people.

const BADGE: Record<NextStep['mode'], string> = { action: 'Your move', working: 'Agents working', waiting: 'Waiting on you', done: 'Done' };

export function NextStepCard({ next, materials, workflow, projectId, run, onAddFeedback, onAdded }: {
  next: NextStep;
  materials: ProjectMaterials;
  workflow: WorkflowView;
  projectId: string;
  run: (action: () => Promise<unknown>, done: string) => Promise<boolean>;
  onAddFeedback: () => void;
  onAdded: (receipt: UploadReceipt) => void;
}) {
  const materialsBase = `/api/projects/${encodeURIComponent(projectId)}/materials`;
  const runsUrl = `/api/projects/${encodeURIComponent(projectId)}/workflow/runs`;
  const action = next.action;
  const pattern = action.kind === 'approve_pattern' ? workflow.patterns.find(item => item.id === action.patternId) : undefined;
  const [instruction, setInstruction] = useState(action.kind === 'approve_pattern' ? action.instructionText : '');
  const brief = workflow.briefs.find(item => item.outputStatus !== 'superseded');
  const defaultDraft = materials.comments.find(item => !item.campaignLabel)?.draftLabel ?? 'Current draft';

  const analyze = () => run(() => send(runsUrl, postJson({ kind: 'analyze' })), 'The Workflow agent started.');
  const write = (instructionVersionId: string) => run(() => send(runsUrl, postJson({ kind: 'consolidate', instructionVersionId })), 'The Workflow agent started.');
  const approve = (patternId: string) => run(async () => {
    const approved = await send<{ instruction: { id: string } }>(`/api/workflow/patterns/${encodeURIComponent(patternId)}/approve`, postJson({ text: instruction }));
    await send(`/api/workflow/instructions/${encodeURIComponent(approved.instruction.id)}/enable`, postJson({ projectId }));
  }, 'Approved and turned on for this project.');
  const enable = (instructionId: string) => run(() => send(`/api/workflow/instructions/${encodeURIComponent(instructionId)}/enable`, postJson({ projectId })), 'Turned on for this project.');

  return <section className="tg-next-step" aria-label="Next step" data-mode={next.mode}>
    <p className="tg-next-badge"><span>{BADGE[next.mode]}</span>Step {next.step} of 4{action.kind !== 'add_feedback' && next.mode !== 'working' && <button type="button" className="tg-link-button" onClick={onAddFeedback}>+ Add feedback</button>}</p>
    <h3>{next.title}</h3>
    <p>{next.body}</p>
    {next.failure && <p className="tg-materials-error" role="alert">{next.failure}</p>}

    {action.kind === 'add_feedback' && <AddFeedback base={materialsBase} defaultDraft={defaultDraft} onDone={async () => undefined} run={run} onAdded={onAdded} />}

    {action.kind === 'analyze' && <div className="tg-next-actions"><button type="button" className="tg-primary" onClick={() => void analyze()}>Find repeated steps</button><span>{materials.comments.length} comments ready</span></div>}

    {action.kind === 'approve_pattern' && <>
      {pattern && pattern.examples.length > 0 && <ul className="tg-next-quotes">{pattern.examples.map(example => <li key={example.commentId}>“{example.excerpt}”<span>{example.campaignLabel ?? 'This campaign'} · round {example.reviewRound}</span></li>)}</ul>}
      <label className="tg-next-field">The instruction the Workflow agent will follow (you can edit it)<textarea value={instruction} onChange={event => setInstruction(event.target.value)} rows={4} maxLength={1500} /></label>
      <div className="tg-next-actions"><button type="button" className="tg-primary" disabled={!instruction.trim()} onClick={() => void approve(action.patternId)}>Approve and turn on</button><button type="button" className="tg-secondary" onClick={() => void analyze()}>Look again</button></div>
    </>}

    {action.kind === 'enable' && <div className="tg-next-actions"><button type="button" className="tg-primary" onClick={() => void enable(action.instructionId)}>Turn on for this project</button></div>}

    {action.kind === 'write_brief' && <div className="tg-next-actions"><button type="button" className="tg-primary" onClick={() => void write(action.instructionId)}>{brief ? 'Write the brief again' : 'Write revision brief'}</button></div>}

    {next.mode === 'working' && <p className="tg-next-working" role="status"><span className="tg-team-dot is-working" />You can keep this open or close it; the agents keep going.</p>}

    {action.kind === 'decide' && <div className="tg-next-decide">
      {materials.conflicts.filter(item => item.status === 'open').map(conflict => <Settle key={conflict.id} title={conflict.summary}
        options={conflict.commentIds.map(id => materials.comments.find(item => item.id === id)).filter(item => item !== undefined).map(item => ({ label: `Go with ${item.author}`, value: `Go with ${item.author}: “${item.body}”` }))}
        onSettle={resolution => run(() => send(`/api/materials/conflicts/${encodeURIComponent(conflict.id)}/resolve`, postJson({ resolution })), 'Conflict resolved.')} />)}
      {materials.decisions.filter(item => item.status === 'open').map(decision => <Settle key={decision.id} title={decision.question} options={[]}
        onSettle={value => run(() => send(`/api/materials/decisions/${encodeURIComponent(decision.id)}/decide`, postJson({ decision: value })), 'Decision recorded.')} />)}
    </div>}

    {brief && (next.step >= 3 && next.mode !== 'working') && <BriefView brief={brief} comments={materials.comments} copyable={next.mode === 'done'} />}
  </section>;
}

function Settle({ title, options, onSettle }: { title: string; options: Array<{ label: string; value: string }>; onSettle: (value: string) => Promise<unknown> }) {
  const [value, setValue] = useState('');
  return <div className="tg-settle">
    <b>{title}</b>
    {options.length > 0 && <div className="tg-next-actions">{options.map(option => <button key={option.label} type="button" className="tg-secondary" onClick={() => void onSettle(option.value)}>{option.label}</button>)}</div>}
    <form className="tg-materials-settle" onSubmit={event => { event.preventDefault(); void onSettle(value).then(() => setValue('')); }}>
      <input value={value} onChange={event => setValue(event.target.value)} aria-label={`Your decision: ${title}`} placeholder={options.length ? 'Or write your own decision' : 'Your decision'} required maxLength={1000} />
      <button type="submit" className="tg-secondary">Record</button>
    </form>
  </div>;
}
