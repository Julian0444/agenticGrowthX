'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useApprovals } from '@/components/approvals/use-approvals';
import { MaterialsPanel } from '@/components/materials/materials-panel';
import { useProjects } from '@/components/projects/use-projects';
import { AgentQuestions } from '@/components/taste/agent-questions';
import { liveMapEvents } from '@/components/taste/live-map-events';
import { TasteMap } from '@/components/taste/taste-map';
import { useAgentActivity } from '@/components/taste/use-agent-activity';
import { useEventTeam } from '@/components/taste/use-event-team';
import { briefFromSaved } from '@/lib/contracts/event-brief';
import type { ThreadView } from '@/lib/contracts/outreach';
import { eventFacts } from '@/lib/events/event-facts';
import { keywordMatch } from '@/lib/events/keyword-match';
import { journeySteps, nextForYou, type JourneyStepId } from '@/lib/studio/journey';
import { StudioOnboarding, type StudioSetup } from './studio-onboarding';
import { Empty, FoundEvents, Outreach, Promotion, RankedEvents, type RankedEvent } from './studio-steps';
import { StudioTeam } from './studio-team';
import '@/components/taste/taste-workspace.css';
import '@/components/approvals/approvals.css';
import './studio.css';

// The guided workspace: one sponsor project as a six-step journey. The left
// column says where you are, the middle shows that step and the one thing to
// do next, and the right column shows who on the team is doing what.

const START_PROJECT = 'Start this project: review the brief against the current stage, check its exit criteria, and move the project forward only when they are met. Keep unknown costs and dates unknown.';
const SPONSOR_CONSTRAINTS = 'We sponsor existing events; we do not host our own event. Recommend sponsorships with sources. Keep unpublished prices, dates and audience sizes unknown and ask the organizer. No sending, spending or public publishing.';
const LOOK_AGAIN = (stageId: string, stage: string) => stageId === 'discover'
  ? `Continue the ${stage} stage for this project. Search the live web for more upcoming events that match the brief (not the local catalog, which only covers past years), then check the stage's exit criteria.`
  : stageId === 'promote'
    ? 'Continue the Promote stage for this project: assign Campaign Launcher to promote our presence at the top planned sponsorship, following the revision brief, and request approval for each post. Nothing is posted.'
    : `Continue the ${stage} stage for this project: do the work its unmet exit criteria need, then check them again.`;

export function Studio() {
  const team = useEventTeam(false);
  const activity = useAgentActivity(Boolean(team.workspace));
  const [busyLocal, setBusyLocal] = useState(false);
  const projects = useProjects(true, Boolean(team.workspace), activity.active.length > 0 || team.running || busyLocal);
  const project = projects.active ?? projects.projects[0] ?? null;
  const projectId = project?.project.id ?? null;
  const working = activity.active.some(item => item.projectId === projectId) || team.running;
  const approvals = useApprovals(true, Boolean(team.workspace), working);
  const [viewing, setViewing] = useState<JourneyStepId | null>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const [briefPassed, setBriefPassed] = useState(false);
  const [threads, setThreads] = useState<ThreadView[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // The workspace snapshot (events, timeline) refreshes on its own: fast while the team works.
  const { refresh } = team;
  useEffect(() => {
    if (!team.workspace) return;
    const timer = setInterval(() => { void refresh().catch(() => undefined); }, working ? 3000 : 12000);
    return () => clearInterval(timer);
  }, [team.workspace, working, refresh]);

  // Whether a revision brief passed review decides if the feedback step is done;
  // email threads show organizer replies and what June read in them.
  const [threadTick, setThreadTick] = useState(0);
  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    const base = `/api/projects/${encodeURIComponent(projectId)}`;
    const load = () => {
      void fetch(`${base}/workflow`, { cache: 'no-store' })
        .then(response => response.ok ? response.json() as Promise<{ briefs: Array<{ outputStatus: string }> }> : null)
        .then(body => { if (!cancelled && body) setBriefPassed(body.briefs.some(item => item.outputStatus === 'PASSED')); })
        .catch(() => undefined);
      void fetch(`${base}/threads`, { cache: 'no-store' })
        .then(response => response.ok ? response.json() as Promise<{ threads: ThreadView[] }> : null)
        .then(body => { if (!cancelled && body) setThreads(body.threads); })
        .catch(() => undefined);
    };
    load();
    const timer = setInterval(load, working ? 3000 : 8000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [projectId, working, threadTick]);

  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(''), 4000); return () => clearTimeout(timer); }, [notice]);

  const brief = team.workspace?.latestBrief ?? null;
  const ranked: RankedEvent[] = useMemo(() => {
    const discovered = team.workspace?.discoveredEvents ?? [];
    const context = { topics: brief?.topics, audience: brief?.audience, goals: project ? [project.project.goal] : [], geography: brief?.geography, from: brief?.from, to: brief?.to };
    return (team.workspace?.opportunities ?? []).filter(item => item.action !== 'host').map(opportunity => {
      const facts = eventFacts(opportunity, discovered);
      // A price the organizer stated in a reply, as June recorded it.
      const stated = threads.filter(thread => thread.opportunityId === opportunity.id).flatMap(thread => thread.terms).map(term => `${term.field}: ${term.value}`);
      return { opportunity, facts, match: keywordMatch(facts, context), stated };
    });
  }, [team.workspace, brief, project, threads]);
  const city = brief ? briefFromSaved(brief).city : 'San Francisco';
  const mapEvents = useMemo(() => liveMapEvents(team.workspace, city).filter(item => item.kind !== 'host'), [team.workspace, city]);

  const act = useCallback(async (action: () => Promise<unknown>, done: string) => {
    setBusyLocal(true); setError('');
    try { await action(); setNotice(done); await Promise.all([projects.refresh(), refresh()]); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'That did not work. Try again.'); }
    finally { setBusyLocal(false); }
  }, [projects, refresh]);

  async function simulateReply(approvalId: string, kind: string) {
    const response = await fetch('/api/demo/reply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approvalId, kind }) });
    const body = await response.json().catch(() => ({})) as { error?: string; queued?: boolean };
    if (!response.ok) throw new Error(body.error ?? 'The reply could not be simulated.');
    setNotice(body.queued ? 'The organizer replied. June is reading it.' : 'The organizer replied.');
    setThreadTick(tick => tick + 1);
    await Promise.all([projects.refresh(), refresh(), approvals.refresh()]).catch(() => undefined);
  }

  async function setUp(setup: StudioSetup) {
    setBusyLocal(true); setError('');
    try {
      void team.extractBrand(setup.brief.website).catch(() => undefined);
      await team.saveBrief(setup.brief, { geography: `${setup.brief.city} and nearby cities`, constraints: SPONSOR_CONSTRAINTS, topics: [setup.brief.preferences?.companyDescription, setup.brief.audience].filter(Boolean).join('; ') });
      const created = await projects.create({ kind: 'sponsor', goal: setup.goal, budget: { amount: setup.budget, currency: 'USD' } });
      await team.askTeam(START_PROJECT, undefined, created.project.id);
      setViewing(null);
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'The project could not start.'); }
    finally { setBusyLocal(false); }
  }

  if (!team.workspace) return <main className="st-loading" role="status">{team.error || 'Opening your workspace…'}</main>;
  if (!brief || !project) return <StudioOnboarding onSubmit={setUp} busy={busyLocal} error={error || team.error} />;

  const started = team.workspace.runs.some(run => run.projectId === project.project.id);
  const projectApprovals = approvals.approvals.filter(item => !item.projectId || item.projectId === project.project.id);
  const pending = projectApprovals.filter(item => item.status === 'pending').length;
  const pendingPosts = projectApprovals.filter(item => item.status === 'pending' && item.kind !== 'send_email').length;
  const stageId = project.stages[project.stageIndex]?.id ?? '';
  const active = activity.active.filter(item => !item.projectId || item.projectId === project.project.id);
  const steps = journeySteps(project, briefPassed);
  // Once every step is done, the last one (Promote) is the one to show.
  const current = steps.find(step => step.status === 'current') ?? (steps.every(step => step.status === 'done') ? steps[steps.length - 1] : steps[0]);
  const shown = steps.find(step => step.id === (viewing ?? current.id)) ?? current;
  const next = nextForYou({ project, active, questions: activity.questions, pendingApprovals: pending, briefPassed, started });
  const runIds = new Set(team.workspace.runs.filter(run => run.projectId === project.project.id).map(run => run.id));
  const events = team.workspace.events.filter(event => runIds.has(event.runId));
  const stageName = project.stages[project.stageIndex]?.name ?? '';
  const busy = busyLocal || working;
  const budget = project.project.budget?.amount ?? null;

  return <div className="st-app">
    <header className="st-header">
      <span className="st-logo"><span /><span /><span /></span>
      <div className="st-title"><b>{brief.company}</b><span>{project.project.goal}</span></div>
      <div className="st-header-links">
        <span className="st-provider">{team.workspace.provider === 'stub' ? 'Test model: no real research' : 'Live agents'}</span>
        <Link href="/classic">Classic view</Link>
        <ResetDemo />
      </div>
    </header>

    <div className="st-layout">
      <nav className="st-journey" aria-label="Project steps">
        <ol>{steps.map(step => <li key={step.id} data-status={step.status} data-viewing={shown.id === step.id}>
          <button type="button" onClick={() => setViewing(step.id === current.id ? null : step.id)} aria-current={step.status === 'current' ? 'step' : undefined}>
            <span className="st-step-dot">{step.status === 'done' ? '✓' : step.number}</span>
            <span><b>{step.name}</b><small>{step.purpose}</small></span>
          </button>
        </li>)}</ol>
        <p className="st-stage-note">Project stage: <b>{stageName}</b>. The team moves on by itself when a stage has what it needs.</p>
      </nav>

      <main id="st-main" className="st-center">
        <section className="st-next" data-kind={next.kind} aria-label="Next for you">
          <p className="st-next-badge">{next.kind === 'working' ? 'Agents working' : next.kind === 'done' ? 'Ready' : 'Next for you'}</p>
          <h1>{next.title}</h1>
          <p>{next.body}</p>
          {next.kind === 'answer' && <AgentQuestions questions={activity.questions} onAnswered={() => { void projects.refresh(); void refresh(); }} />}
          <div className="st-actions">
            {next.kind === 'start' && <button className="st-primary" disabled={busy} onClick={() => void act(() => team.askTeam(START_PROJECT, undefined, project.project.id), 'The team started.')}>Start the team</button>}
            {next.kind === 'approve' && shown.id !== (pendingPosts ? 'launch' : 'reach') && <button className="st-primary" onClick={() => setViewing(pendingPosts ? 'launch' : 'reach')}>Review the drafts</button>}
            {next.kind === 'feedback' && shown.id !== 'feedback' && <button className="st-primary" onClick={() => setViewing('feedback')}>Open feedback</button>}
            {next.kind === 'stuck' && <button className="st-primary" disabled={busy} onClick={() => void act(() => team.askTeam(LOOK_AGAIN(stageId, stageName), undefined, project.project.id), 'The team is looking again.')}>Ask the team to look again</button>}
            {(next.kind === 'stuck' || next.kind === 'advance') && next.moveTo && <button className={next.kind === 'advance' ? 'st-primary' : 'st-secondary'} disabled={busy} onClick={() => void act(() => projects.control(project.project.id, 'move', next.moveTo!.id), `Moved on to ${next.moveTo!.name}.`)}>Move on to {next.moveTo.name}</button>}
            {next.kind === 'promote' && next.moveTo && <button className="st-primary" disabled={busy} onClick={() => void act(async () => { await projects.control(project.project.id, 'move', next.moveTo!.id); setViewing(null); }, 'Promote started: Noa is handing it to Ari.')}>Start the promotion</button>}
          </div>
          {next.kind === 'working' && <span className="st-dots" aria-hidden="true"><i /><i /><i /></span>}
        </section>
        {error && <p className="st-error" role="alert">{error}</p>}
        {notice && !error && <p className="st-notice" role="status">{notice}</p>}

        <section className="st-step" aria-label={shown.name}>
          <header><span className="st-step-number">Step {shown.number} of 6</span><h2>{shown.name}</h2><p>{shown.purpose}</p>
            {shown.id !== current.id && <button type="button" className="st-link" onClick={() => setViewing(null)}>Back to the current step</button>}</header>

          {shown.id === 'brief' && <dl className="st-brief">
            <div><dt>Company</dt><dd>{brief.company === brief.website.replace(/^https?:\/\//, '').replace(/^www\./, '') ? brief.website : `${brief.company} · ${brief.website}`}</dd></div>
            <div><dt>Who you want to meet</dt><dd>{brief.audience}</dd></div>
            <div><dt>Where and when</dt><dd>{city} · {brief.from} to {brief.to}</dd></div>
            <div><dt>Budget</dt><dd>{budget ? `$${budget.toLocaleString()} USD` : 'Not decided'}</dd></div>
            {brief.preferences?.notes && <div><dt>Notes for the team</dt><dd>{brief.preferences.notes}</dd></div>}
            <div><dt>Project goal</dt><dd>{project.project.goal}</dd></div>
          </dl>}

          {(shown.id === 'find' || shown.id === 'rank') && <div className="st-map"><TasteMap events={mapEvents} selectedId={selectedId} onSelect={id => setSelectedId(id)} city={city} /></div>}
          {shown.id === 'find' && <FoundEvents ranked={ranked} discovered={team.workspace.discoveredEvents ?? []} selectedId={selectedId} onSelect={id => setSelectedId(id === selectedId ? undefined : id)} working={working} />}
          {shown.id === 'rank' && <RankedEvents ranked={ranked} selectedId={selectedId} onSelect={id => setSelectedId(id === selectedId ? undefined : id)} working={working} budget={budget} />}
          {shown.id === 'reach' && <Outreach approvals={projectApprovals} threads={threads} courseMode={approvals.courseMode} working={working} onDecide={approvals.decide} onRevise={approvals.revise} onSimulateReply={simulateReply} />}
          {shown.id === 'feedback' && <MaterialsPanel projectId={project.project.id} />}
          {shown.id === 'launch' && (stageId === 'promote' || stageId === 'learn' || project.project.status === 'completed'
            ? <Promotion approvals={projectApprovals} working={working} onDecide={approvals.decide} onRevise={approvals.revise} />
            : <Empty working={false} text={briefPassed ? 'The revision brief passed review. Start the promotion from the card above: Ari plans it and drafts each post, following the brief.' : 'Promotion opens after the feedback step: Ari’s posts follow the checked revision brief.'} />)}
        </section>
      </main>

      <StudioTeam active={active} recent={activity.recent} events={events} />
    </div>
  </div>;
}

/** Demo only: stop all work, forget this workspace and start over from the brief form. */
function ResetDemo() {
  const [state, setState] = useState<'idle' | 'confirm' | 'busy'>('idle');
  async function reset() {
    setState('busy');
    try { await fetch('/api/demo/reset', { method: 'POST' }); } finally { window.location.assign('/'); }
  }
  if (state === 'idle') return <button type="button" className="st-reset" onClick={() => setState('confirm')}>Reset demo</button>;
  return <span className="st-reset-confirm" role="group" aria-label="Reset demo">
    Stop the team and start over?
    <button type="button" className="st-reset is-danger" disabled={state === 'busy'} onClick={() => void reset()}>{state === 'busy' ? 'Resetting…' : 'Yes, reset'}</button>
    <button type="button" className="st-reset" disabled={state === 'busy'} onClick={() => setState('idle')}>Cancel</button>
  </span>;
}
