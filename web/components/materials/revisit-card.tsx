'use client';
import type { ProjectMaterials } from '@/lib/contracts/materials';
import { STEP_NAMES, type StepNumber, type WorkflowView } from '@/lib/materials/next-step';
import { AddFeedback, type UploadReceipt } from './add-feedback';
import { BriefView } from './brief-view';
import { postJson, send } from './request';

// Going back to an earlier step: add more feedback, look for the repeated
// step again, rewrite the brief, or review what people settled. Nothing is
// erased: comments are evidence, and a new round is simply new feedback.

export function RevisitCard({ step, materials, workflow, projectId, run, onBack, onShowHistory, onAdded }: {
  step: StepNumber;
  materials: ProjectMaterials;
  workflow: WorkflowView;
  projectId: string;
  run: (action: () => Promise<unknown>, done: string) => Promise<boolean>;
  onBack: () => void;
  onShowHistory: () => void;
  onAdded: (receipt: UploadReceipt) => void;
}) {
  const materialsBase = `/api/projects/${encodeURIComponent(projectId)}/materials`;
  const runsUrl = `/api/projects/${encodeURIComponent(projectId)}/workflow/runs`;
  const runnable = workflow.instructions.find(item => item.status === 'approved' && item.enabledHere);
  const brief = workflow.briefs.find(item => item.outputStatus !== 'superseded');
  const busy = workflow.runs.some(item => item.status === 'queued' || item.status === 'running');
  const current = materials.comments.filter(item => !item.campaignLabel);
  const rounds = [...new Set(current.map(item => Number(item.reviewRound)).filter(Number.isFinite))];
  const defaultDraft = current.at(-1)?.draftLabel ?? 'Current draft';
  const settled = [...materials.conflicts.filter(item => item.status === 'resolved'), ...materials.decisions.filter(item => item.status === 'decided')];

  return <section className="tg-next-step" aria-label="Earlier step" data-mode="action">
    <p className="tg-next-badge"><span>Going back</span>Step {step} of 4 · {STEP_NAMES[step]}</p>

    {step === 1 && <>
      <h3>Add more feedback</h3>
      <p>New comments are added to what is already here; nothing is replaced. For a new review round, open “Campaign, round and draft” and use round {rounds.length ? Math.max(...rounds) + 1 : 2}. The next step will offer to write the brief again.</p>
      <AddFeedback base={materialsBase} defaultDraft={defaultDraft} onDone={async () => undefined} run={run} onAdded={onAdded} />
    </>}

    {step === 2 && <>
      <h3>The step your team repeats</h3>
      {runnable ? <p>The Workflow agent follows version {runnable.version} of this instruction: “{runnable.text}”</p> : <p>No instruction is turned on for this project yet.</p>}
      <div className="tg-next-actions">
        <button type="button" className="tg-primary" disabled={busy} onClick={() => void run(() => send(runsUrl, postJson({ kind: 'analyze' })), 'The Workflow agent started.').then(ok => { if (ok) onBack(); })}>Look for repeated steps again</button>
        <button type="button" className="tg-secondary" onClick={onShowHistory}>Edit, turn off or revoke the instruction</button>
      </div>
    </>}

    {step === 3 && <>
      <h3>The revision brief</h3>
      {brief ? <BriefView brief={brief} comments={materials.comments} copyable /> : <p>No brief yet.</p>}
      {runnable && <div className="tg-next-actions"><button type="button" className="tg-primary" disabled={busy} onClick={() => void run(() => send(runsUrl, postJson({ kind: 'consolidate', instructionVersionId: runnable.id })), 'The Workflow agent started.').then(ok => { if (ok) onBack(); })}>Write the brief again</button></div>}
    </>}

    {step === 4 && <>
      <h3>What people decided</h3>
      {settled.length === 0 ? <p>Nothing has been settled yet.</p> : <ul className="tg-next-quotes">{settled.map(item => 'summary' in item
        ? <li key={item.id}>{item.summary}<span>Resolved by a person: {item.resolution}</span></li>
        : <li key={item.id}>{item.question}<span>Decided by a person: {item.decision}</span></li>)}</ul>}
      <p>A decision stays recorded. If the team changes its mind, flag the comments again under Feedback below.</p>
    </>}

    <div className="tg-next-actions"><button type="button" className="tg-link-button" onClick={onBack}>Back to the next step</button></div>
  </section>;
}
