import type { AgentActivityItem, AgentQuestion } from '@/lib/contracts/agent-activity';
import { ROLE_ACTIVITY, TEAM_PERSONAS } from '@/lib/contracts/agent-activity';
import type { ProjectSummary } from '@/lib/contracts/project';

// The project as a six-step journey, and the one thing to do next. Pure: it
// reads the project's stage, what the agents are doing, what waits for a
// person and whether a revision brief passed review, and changes nothing.

export type JourneyStepId = 'brief' | 'find' | 'rank' | 'reach' | 'feedback' | 'launch';
export type JourneyStatus = 'done' | 'current' | 'upcoming';

export interface JourneyStep {
  id: JourneyStepId;
  number: number;
  name: string;
  /** One line under the name: what the step is for. */
  purpose: string;
  status: JourneyStatus;
}

export type NextKind =
  | 'working'          // agents are on it; nothing to click
  | 'answer'           // an agent asked a question
  | 'approve'          // drafts wait in Approvals
  | 'feedback'         // the revision brief step needs you
  | 'stuck'            // the stage cannot finish on its own
  | 'advance'          // the stage is done but has not moved on
  | 'start'            // the project has not started
  | 'promote'          // the brief passed: start the Promote stage
  | 'done';

export interface NextForYou {
  kind: NextKind;
  title: string;
  body: string;
  /** For stuck and advance: the stage a person can move the project to. */
  moveTo?: { id: string; name: string };
}

export interface JourneyInput {
  project: ProjectSummary;
  /** Tasks queued or running for this project. */
  active: AgentActivityItem[];
  /** Questions agents are waiting on (all projects; matched by goal). */
  questions: AgentQuestion[];
  /** Approval requests pending for this project. */
  pendingApprovals: number;
  /** A revision brief for this project passed review. */
  briefPassed: boolean;
  /** The project has had at least one run. */
  started: boolean;
}

const STEPS: Array<Omit<JourneyStep, 'status' | 'number'>> = [
  { id: 'brief', name: 'Brief', purpose: 'Who you are and who you want to meet' },
  { id: 'find', name: 'Find events', purpose: 'Agents search the web for real events' },
  { id: 'rank', name: 'Rank', purpose: 'Fit, price and budget, with sources' },
  { id: 'reach', name: 'Reach out', purpose: 'Drafts to organizers wait for your OK' },
  { id: 'feedback', name: 'Feedback → brief', purpose: 'Your team’s comments become one checked brief' },
  { id: 'launch', name: 'Promote', purpose: 'Ari drafts the promotion from the brief; you approve it' },
];

const STAGE_STEP: Record<string, JourneyStepId> = {
  intake: 'brief', discover: 'find', qualify: 'rank', engage: 'reach', build: 'launch', promote: 'launch', learn: 'launch',
};

export function personaFor(role: string) {
  return TEAM_PERSONAS.find(persona => (persona.roles as readonly string[]).includes(role)) ?? TEAM_PERSONAS[0];
}

/** The step the project is on. After outreach, the feedback step comes before launch until a brief passes. */
export function currentStep(project: ProjectSummary, briefPassed: boolean): JourneyStepId {
  const stage = project.stages[project.stageIndex]?.id ?? 'intake';
  const step = STAGE_STEP[stage] ?? 'brief';
  // Promote and Learn are launch whatever happened before; Build waits for the feedback step.
  if (stage === 'promote' || stage === 'learn') return 'launch';
  return step === 'launch' && !briefPassed ? 'feedback' : step;
}

export function journeySteps(project: ProjectSummary, briefPassed: boolean): JourneyStep[] {
  const current = STEPS.findIndex(step => step.id === currentStep(project, briefPassed));
  return STEPS.map((step, index) => ({
    ...step, number: index + 1,
    status: step.id === 'feedback' && briefPassed ? 'done' : index < current || (step.id === 'launch' && finished(project)) ? 'done' : index === current ? 'current' : 'upcoming',
  }));
}

/** The promotion is approved: the project reached Learn or finished. */
const finished = (project: ProjectSummary) => project.stages[project.stageIndex]?.id === 'learn' || project.project.status === 'completed';

const list = (items: string[]) => items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

export function nextForYou(input: JourneyInput): NextForYou {
  const { project, active, pendingApprovals, briefPassed } = input;
  const stage = project.stages[project.stageIndex];
  const following = project.stages[project.stageIndex + 1];
  const step = currentStep(project, briefPassed);
  const question = input.questions.find(item => !item.projectGoal || item.projectGoal === project.project.goal);

  if (question) {
    const persona = personaFor(question.role);
    return { kind: 'answer', title: `${persona.name} has a question for you`, body: question.question };
  }
  if (pendingApprovals > 0) {
    return stage?.id === 'promote'
      ? { kind: 'approve', title: `${pendingApprovals} promotion post${pendingApprovals === 1 ? '' : 's'} wait for your OK`, body: 'Nothing is posted until you approve. An approved post is copy ready to publish; in course mode nothing is posted for you.' }
      : { kind: 'approve', title: `${pendingApprovals} draft${pendingApprovals === 1 ? '' : 's'} wait for your OK`, body: 'Nothing is sent until you approve. In course mode an approved email is simulated.' };
  }
  // The end of the journey stays on screen while Noa works on the Learn report.
  if (step === 'launch' && finished(project)) {
    return { kind: 'done', title: 'The promotion is approved', body: 'Every post Ari drafted was decided by you and the approved ones are ready to publish. In course mode nothing is posted. After the event, Noa writes the report in Learn.' };
  }
  if (active.length > 0) {
    const doing = new Map<string, string>();
    for (const item of active) {
      const name = personaFor(item.role).name;
      if (!doing.has(name)) doing.set(name, `${name} is ${ROLE_ACTIVITY[item.role].doing.toLowerCase()}`);
    }
    return { kind: 'working', title: 'Your team is working', body: `${list([...doing.values()])}. This page updates on its own.` };
  }
  if (!input.started) {
    return { kind: 'start', title: 'Start the project', body: 'Noa checks your brief, then the team starts looking for events.' };
  }
  if (step === 'feedback') {
    return { kind: 'feedback', title: 'Turn your team’s feedback into one checked brief', body: 'Upload the reviewers’ comments. The Workflow agent writes the brief, the Review agent checks it, and you settle what they disagree on.' };
  }
  if (step === 'launch' && stage?.id !== 'promote') {
    const promote = project.stages.find(item => item.id === 'promote');
    return { kind: 'promote', title: 'Ready to promote your sponsorship', body: 'The revision brief passed review. Ari plans the promotion of your sponsorship and drafts each post, following the brief. Every post waits for your OK.', moveTo: promote };
  }
  const unmet = project.criteria.filter(item => !item.met);
  if (stage?.id === 'promote' && unmet.length === 0) {
    return { kind: 'advance', title: 'The promotion is approved', body: 'You decided every post Ari drafted; the approved ones are ready to publish. Move on to Learn to close the project: after the event, Noa writes the report there.', moveTo: following };
  }
  if (unmet.length === 0 && following) {
    return { kind: 'advance', title: `${stage?.name ?? 'This stage'} is done`, body: `Everything it needs is in place. Move on to ${following.name}.`, moveTo: following };
  }
  return {
    kind: 'stuck',
    title: `${stage?.name ?? 'This stage'} stopped short`,
    body: `${unmet.map(item => item.detail).join(' ')} The team has stopped working on it. Ask them to look again, or move on with what you have.`,
    moveTo: following,
  };
}
