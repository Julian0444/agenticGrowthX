import type { CourseRun, InstructionVersion, RevisionBrief, WorkflowPattern } from '@/lib/contracts/course';
import type { ProjectMaterials } from '@/lib/contracts/materials';

// Decides the one thing a person should do next in the feedback → revision
// brief flow, so the Materials dialog never leaves them asking "what now?".
// Pure: it reads saved state and never changes it.

export interface WorkflowView {
  patterns: WorkflowPattern[];
  instructions: Array<InstructionVersion & { enabledHere: boolean }>;
  briefs: RevisionBrief[];
  runs: CourseRun[];
}

export type StepNumber = 1 | 2 | 3 | 4;
export type StepStatus = 'done' | 'now' | 'todo';

export type NextAction =
  | { kind: 'add_feedback' }
  | { kind: 'analyze' }
  | { kind: 'approve_pattern'; patternId: string; instructionText: string }
  | { kind: 'enable'; instructionId: string }
  | { kind: 'write_brief'; instructionId: string }
  | { kind: 'decide' }
  | { kind: 'none' };

export interface NextStep {
  step: StepNumber;
  /** action: a person can act now; working: an agent is running; waiting: a person must decide; done: nothing left. */
  mode: 'action' | 'working' | 'waiting' | 'done';
  title: string;
  body: string;
  action: NextAction;
  /** A failed run to report above the step, with what went wrong. */
  failure: string | null;
  steps: Array<{ number: StepNumber; name: string; status: StepStatus }>;
}

export const STEP_NAMES: Record<StepNumber, string> = {
  1: 'Add feedback',
  2: 'Approve the repeated step',
  3: 'Get the checked brief',
  4: 'Decide what’s left',
};

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function strip(current: StepNumber, finished: boolean): NextStep['steps'] {
  return ([1, 2, 3, 4] as StepNumber[]).map(number => ({
    number, name: STEP_NAMES[number],
    status: finished || number < current ? 'done' : number === current ? 'now' : 'todo',
  }));
}

export function nextStep(materials: ProjectMaterials, workflow: WorkflowView): NextStep {
  const comments = materials.comments;
  const latestRun = workflow.runs[0];
  const failure = latestRun?.status === 'failed'
    ? `The last ${latestRun.kind === 'analyze' ? 'search for repeated steps' : 'revision brief'} didn’t finish: ${latestRun.detail ?? 'the run failed'}. You can try again.`
    : null;
  const make = (step: StepNumber, mode: NextStep['mode'], title: string, body: string, action: NextAction): NextStep =>
    ({ step, mode, title, body, action, failure, steps: strip(step, mode === 'done') });

  if (latestRun && (latestRun.status === 'queued' || latestRun.status === 'running')) {
    return latestRun.kind === 'analyze'
      ? make(2, 'working', 'The Workflow agent is reading your feedback', `It is looking for a step your team repeats across campaigns, in ${plural(comments.length, 'comment')}. This usually takes under a minute.`, { kind: 'none' })
      : make(3, 'working', 'The Workflow agent is writing the brief', 'Then the Review agent checks every change against the comments it cites. This usually takes under a minute.', { kind: 'none' });
  }

  if (comments.length === 0) {
    return make(1, 'action', 'Start by adding feedback', 'Upload a feedback CSV or type a comment. Include feedback from earlier campaigns too, so the Workflow agent can spot what your team repeats.', { kind: 'add_feedback' });
  }

  const live = workflow.instructions.filter(item => item.status !== 'revoked');
  const runnable = live.find(item => item.status === 'approved' && item.enabledHere);

  if (!runnable) {
    const approvedElsewhere = live.find(item => item.status === 'approved');
    if (approvedElsewhere) {
      return make(2, 'action', 'Turn on the approved instruction for this project', `Version ${approvedElsewhere.version} is approved but not turned on here yet. Nothing runs until you do.`, { kind: 'enable', instructionId: approvedElsewhere.id });
    }
    const disabled = live.find(item => item.status === 'disabled');
    if (disabled) {
      return make(2, 'action', 'The approved instruction is turned off', `Version ${disabled.version} was disabled, so no brief can be written. Restore it under Instructions and history, or revoke it to start over.`, { kind: 'none' });
    }
    const pending = workflow.patterns.find(pattern => pattern.status === 'proposable' && !workflow.instructions.some(item => item.history.length > 0 && item.text === pattern.instructionText));
    if (pending) {
      return make(2, 'waiting', `Your team repeats this step: ${pending.taskType}`, `${pending.reason} Read the evidence, edit the instruction if you like, then approve it. Nothing runs until you do.`, { kind: 'approve_pattern', patternId: pending.id, instructionText: pending.instructionText });
    }
    const weak = workflow.patterns.find(pattern => pattern.status === 'insufficient_evidence');
    if (weak && workflow.patterns[0] === weak) {
      return make(2, 'action', 'Not enough history to suggest an automation yet', `${weak.reason} Add feedback from at least two earlier campaigns or review rounds, then look again.`, { kind: 'analyze' });
    }
    return make(2, 'action', 'Find the step your team repeats', `The Workflow agent reads your ${plural(comments.length, 'comment')} and suggests one step to automate, quoting the comments as evidence.`, { kind: 'analyze' });
  }

  const brief = workflow.briefs.find(item => item.outputStatus !== 'superseded');
  if (!brief) {
    return make(3, 'action', 'Write the revision brief', 'The Workflow agent turns this campaign’s comments into one list of changes, and the Review agent checks it before you rely on it.', { kind: 'write_brief', instructionId: runnable.id });
  }
  const newComments = comments.filter(comment => comment.createdAt > brief.createdAt).length;
  if (newComments > 0) {
    return make(3, 'action', 'New feedback since the last brief', `${plural(newComments, 'comment')} arrived after this brief was written. Write it again to include them.`, { kind: 'write_brief', instructionId: runnable.id });
  }
  const settledSince = [
    ...materials.conflicts.filter(item => item.resolvedAt && item.resolvedAt > brief.createdAt),
    ...materials.decisions.filter(item => item.decidedAt && item.decidedAt > brief.createdAt),
  ].length;
  if (settledSince > 0) {
    return make(3, 'action', 'Update the brief with your decisions', `You settled ${plural(settledSince, 'question')} after this brief was written. Write it again so the brief reflects them.`, { kind: 'write_brief', instructionId: runnable.id });
  }
  if (brief.outputStatus === 'needs_human_review') {
    const blocking = brief.findings.filter(item => item.severity === 'blocking').length;
    return make(3, 'waiting', 'The Review agent didn’t pass this brief', `It found ${plural(blocking, 'blocking problem')} the Workflow agent couldn’t fix. Read the findings below before relying on the brief, or write it again.`, { kind: 'write_brief', instructionId: runnable.id });
  }

  const open = materials.conflicts.filter(item => item.status === 'open').length + materials.decisions.filter(item => item.status === 'open').length;
  if (open > 0) {
    return make(4, 'waiting', `${plural(open, 'question')} left for you`, 'Reviewers disagree, or a choice is still open. The agents won’t pick a side: settle each one below.', { kind: 'decide' });
  }
  return make(4, 'done', 'The brief is ready', 'Every change cites its comments and the Review agent passed it. June and Ari read this brief before they draft the invitation and outreach: they apply its changes and leave anything still open undecided.', { kind: 'none' });
}
