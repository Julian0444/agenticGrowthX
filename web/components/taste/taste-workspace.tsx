'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, ArrowUp, Check, FileText, Globe2, Inbox, Layers, MapPin, X, Search, PanelLeftClose, PanelLeftOpen, Maximize2, Plus } from 'lucide-react';
import { TasteMap } from './taste-map';
import { TeamCard, TeamDetails, teamOutput } from './team-results';
import { BriefForm } from './brief-form';
import { DEFAULT_BRIEF, briefFromSaved, upcomingWindow, windowHasPassed, type TeamBrief } from '@/lib/contracts/event-brief';
import { TeamActivity, TEAM_MEMBERS } from './team-activity';
import { liveMapEvents } from './live-map-events';
import { useEventTeam } from './use-event-team';
import { ProjectList } from '@/components/projects/project-list';
import { DiscoveredEventList } from '@/components/taste/discovered-events';
import { EventCard } from '@/components/taste/event-card';
import { AgentTaskBar } from '@/components/taste/agent-task-bar';
import { AgentQuestions } from '@/components/taste/agent-questions';
import { useAgentActivity } from '@/components/taste/use-agent-activity';
import type { AgentActivityItem } from '@/lib/contracts/agent-activity';
import { eventFacts } from '@/lib/events/event-facts';
import { keywordMatch } from '@/lib/events/keyword-match';
import { ApprovalInbox } from '@/components/approvals/approval-inbox';
import { useApprovals } from '@/components/approvals/use-approvals';
import { ProjectReportView } from '@/components/projects/project-report';
import { MaterialsPanel } from '@/components/materials/materials-panel';
import { ProjectStageBar } from '@/components/projects/project-stage-bar';
import { useProjects } from '@/components/projects/use-projects';
import type { CreateProjectRequest } from '@/lib/contracts/project';
import { brandForWebsite, websiteHost, type CompanyBrand } from '@/lib/contracts/company-brand';

type Brief = TeamBrief;
type Filter = 'all' | 'host' | 'sponsor';
const defaultBrief = DEFAULT_BRIEF;
const BRIEF_KEY = 'growthx:taste-brief:v2';
const BRAND_LOOKUP_OFF = 'Brand look-up (logo and colors) is off on this server. Everything else works; fill in your brief.';
const START_PROJECT = 'Start this project: review the brief against the current stage, check its exit criteria, and move the project forward only when they are met. Keep unknown costs and dates unknown.';
/** The company's own logo when its brand has one; otherwise its domain as text. */
function CompanyMark({ brand, website }: { brand: CompanyBrand | null; website: string }) {
  const name = brand?.name || websiteHost(website) || 'Your company';
  return brand?.logoUrl ? <img className="tg-company-logo" src={brand.logoUrl} alt={name} /> : <span className="tg-company-name">{name}</span>;
}

function Brand({ onClick }: { onClick: () => void }) {
  return <button className="tg-brand" onClick={onClick} aria-label="GrowthX home"><span className="tg-brand-icon"><span /><span /><span /></span>GrowthX</button>;
}
function Dialog({ title, children, onClose, wide = false, centered = false }: { title: string; children: React.ReactNode; onClose: () => void; wide?: boolean; centered?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className={`tg-dialog ${wide ? 'tg-dialog-wide' : ''} ${centered ? 'tg-dialog-center' : ''}`} aria-label={title} onCancel={onClose} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="tg-dialog-inner"><button className="tg-close" aria-label="Close details" onClick={onClose}><X size={18} /></button>{children}</div>
  </dialog>;
}

export function TasteWorkspace() {
  const team = useEventTeam();
  const projects = useProjects(true, Boolean(team.workspace), team.running);
  const [showProjects, setShowProjects] = useState(false);
  const [showApprovals, setShowApprovals] = useState(false);
  const [showReport, setShowReport] = useState(false);
  const [showMaterials, setShowMaterials] = useState(false);
  const approvals = useApprovals(true, Boolean(team.workspace), team.running || showApprovals);
  const [view, setView] = useState<'welcome' | 'setup' | 'plan'>('welcome');
  const [brief, setBrief] = useState<Brief>(() => ({ ...defaultBrief, ...upcomingWindow() }));
  const [hasBrief, setHasBrief] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [world, setWorld] = useState(false);
  const [search, setSearch] = useState('');
  const [panelWidth, setPanelWidth] = useState(384);
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [showTeam, setShowTeam] = useState(false);
  const [message, setMessage] = useState('');
  const [prompt, setPrompt] = useState('');
  const [answer, setAnswer] = useState('');
  const [siteError, setSiteError] = useState('');
  const [brandNote, setBrandNote] = useState('');
  const starting = useRef(false);
  const [preparing, setPreparing] = useState(false);
  const responseText = answer || team.error || team.answer;
  const brand = brandForWebsite(team.brand, brief.website);
  // Restore the saved brief once, the first time the workspace snapshot arrives.
  // Adjusting state during render avoids a cascading render from an effect.
  const [restored, setRestored] = useState(false);
  if (!restored && team.workspace) {
    setRestored(true);
    if (team.workspace.latestBrief) { setBrief(briefFromSaved(team.workspace.latestBrief)); setHasBrief(true); setView('plan'); }
  }
  useEffect(() => {
    // Hydrate the browser-only brief cache after the server-rendered welcome screen.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    try { const saved = JSON.parse(localStorage.getItem(BRIEF_KEY) ?? 'null'); if (saved && typeof saved.website === 'string' && typeof saved.budget === 'string') { setBrief({ ...defaultBrief, ...upcomingWindow(), ...saved }); setHasBrief(true); } } catch { /* Use the editable default brief when local storage is unavailable. */ }
  }, []);
  useEffect(() => { if (!message) return; const timer = setTimeout(() => setMessage(''), 3200); return () => clearTimeout(timer); }, [message]);
  const selectedRemote = team.workspace?.opportunities.find(item => item.id === selectedId);
  const remoteDraft = team.workspace?.drafts.find(draft => draft.opportunityId === selectedRemote?.id);
  const remoteOutput = teamOutput(team.workspace, selectedRemote?.id);
  // What each agent is doing; clicking one opens what it is working on.
  const activity = useAgentActivity(Boolean(team.workspace));
  // Agents also start work on their own (a stage change, an approval, a schedule). When they are busy and
  // this screen is not following a run, pick up the active one so the plan and the stage stay current.
  const agentsBusy = activity.active.length > 0;
  const followTeam = team.follow;
  useEffect(() => { if (agentsBusy && !team.running) void followTeam().catch(() => undefined); }, [agentsBusy, team.running, followTeam]);
  function openActivity(item: AgentActivityItem | null) {
    if (!item) { setShowTeam(true); return; }
    if (item.status === 'waiting_input') { setShowTeam(true); return; }
    if (item.opportunityId && team.workspace?.opportunities.some(opportunity => opportunity.id === item.opportunityId)) { setSelectedId(item.opportunityId); return; }
    if (item.role === 'partnerships' || item.role === 'campaign') { setShowApprovals(true); return; }
    if (item.projectId) { projects.setActiveId(item.projectId); setShowProjects(true); return; }
    setShowTeam(true);
  }
  // Every event's known facts and its keyword match with the brief and the projects' goals.
  const latestBrief = team.workspace?.latestBrief ?? null;
  const projectGoals = projects.projects.map(item => item.project.goal).join('\n');
  const eventInfo = useMemo(() => {
    const discovered = team.workspace?.discoveredEvents ?? [];
    const context = { topics: latestBrief?.topics, audience: latestBrief?.audience, goals: projectGoals ? projectGoals.split('\n') : [], geography: latestBrief?.geography, from: latestBrief?.from, to: latestBrief?.to };
    return new Map((team.workspace?.opportunities ?? []).map(item => {
      const facts = eventFacts(item, discovered);
      return [item.id, { facts, match: item.action === 'host' ? undefined : keywordMatch(facts, context) }] as const;
    }));
  }, [team.workspace?.opportunities, team.workspace?.discoveredEvents, latestBrief, projectGoals]);
  // Your own events first, then the best keyword matches.
  const teamOpportunities = (team.workspace?.opportunities.filter(item => (filter === 'all' || item.action === filter) && (!search || `${item.title} ${item.rationale} ${eventInfo.get(item.id)?.facts.description ?? ''}`.toLowerCase().includes(search.toLowerCase()))) ?? [])
    .sort((a, b) => Number(b.action === 'host') - Number(a.action === 'host') || (eventInfo.get(b.id)?.match?.score ?? 0) - (eventInfo.get(a.id)?.match?.score ?? 0));
  const mappedEvents = useMemo(() => liveMapEvents(team.workspace, brief.city).filter(item => (filter === 'all' || item.kind === filter) && (world || item.region === 'sf') && (!search || `${item.title} ${item.reason}`.toLowerCase().includes(search.toLowerCase()))), [team.workspace, filter, world, search, brief.city]);
  function continueOnboarding(event?: FormEvent) {
    event?.preventDefault();
    try {
      const url = new URL(brief.website.includes('://') ? brief.website : `https://${brief.website}`);
      if (!['https:', 'http:'].includes(url.protocol) || !url.hostname.includes('.')) throw new Error();
      setSiteError(''); setBrandNote(''); setView('setup');
      // Brand look-up (logo and colors) is optional: without a Taste key it is off, and nothing else depends on it.
      void team.extractBrand(brief.website).then(found => { if (!found) setBrandNote(BRAND_LOOKUP_OFF); }).catch(error => {
        if (/not configured/i.test(error.message)) setBrandNote(BRAND_LOOKUP_OFF);
        else setSiteError(error.message);
      });
    } catch { setSiteError('Enter your company website.'); }
  }
  async function openPlan(nextBrief = brief) {
    if (starting.current) { setView('plan'); return; }
    if (team.running) {
      // The team is mid-run: save the new brief for its next task, but do not start a second run.
      try { localStorage.setItem(BRIEF_KEY, JSON.stringify(nextBrief)); } catch { /* Server persists the brief. */ }
      setHasBrief(true); setView('plan');
      try { await team.saveBrief(nextBrief); setAnswer('Your brief is saved. The team uses it from its next task.'); }
      catch (error) { setAnswer(error instanceof Error ? error.message : 'Your brief could not be saved.'); }
      return;
    }
    starting.current = true; setPreparing(true);
    try { localStorage.setItem(BRIEF_KEY, JSON.stringify(nextBrief)); } catch { /* Server persists the brief. */ }
    setHasBrief(true); setView('plan'); setAnswer('');
    try {
      await team.saveBrief(nextBrief);
      await team.askTeam('First analyze the company brand with saveBrandAnalysis: product, audience, positioning and event strategy. Consider every optional preference in our brief, including existing events, success metric, guest count, formats, partners, atmosphere, access needs and notes. Then propose one original owned event, have Producer create an editable draft and a branded preview, then research relevant existing events and prepare one sponsorship approach. Use our brief and brand. Keep venue, date, capacity and budget assumptions explicit.');
    } catch (error) { setAnswer(error instanceof Error ? error.message : 'Your team could not start.'); }
    finally { starting.current = false; setPreparing(false); }
  }
  function ask(value: string) {
    if (!value.trim() || team.running) return;
    setPrompt(''); setAnswer(''); team.clearAnswer(); team.clearError();
    void team.askTeam(value, selectedId, projects.activeId).catch(error => setAnswer(error.message));
  }
  async function createProject(input: CreateProjectRequest) {
    const summary = await projects.create(input);
    setShowProjects(false);
    setMessage('Project created. It starts at Intake.');
    // The Lead reviews Intake straight away; a missing model leaves the project waiting at Intake.
    void team.askTeam(START_PROJECT, undefined, summary.project.id).catch(error => setAnswer(error.message));
  }
  return <div className="tg-app">
    <a className="tg-skip" href="#tg-main">Skip to content</a>
    {view !== 'plan' ? <main id="tg-main" className="tg-onboarding">
      <section className="tg-onboarding-left"><header><Brand onClick={() => setView('welcome')} />{hasBrief && <button className="tg-text-button" onClick={() => setView('plan')}>Open your plan</button>}</header>
        <div className="tg-onboarding-content">
          {view === 'welcome' ? <><h1>Make your next<br/>event matter.</h1><p className="tg-welcome-copy">Your brand. A plan worth bringing people together for.</p><form onSubmit={continueOnboarding}><label htmlFor="company-site">Your company website</label><div className="tg-website-field"><Globe2 size={18} /><input id="company-site" autoComplete="url" value={brief.website} onChange={e => { setBrief({ ...brief, website: e.target.value }); setSiteError(''); }} placeholder="yourcompany.com" required /></div>{siteError && <p className="tg-form-error" role="alert">{siteError}</p>}<button className="tg-primary tg-full" type="submit">Continue</button></form></> : <><button className="tg-back" onClick={() => setView('welcome')}><ArrowLeft size={15} />Back</button><span className="tg-step-label">Step 2 of 2 · Your brief</span><h1>Make it yours.</h1><p className="tg-welcome-copy">A few details to shape your event plan.</p>{siteError && <p className="tg-form-error" role="alert">{siteError}</p>}{brandNote && <p className="tg-note" role="status">{brandNote}</p>}<BriefForm brief={brief} onChange={setBrief} onSubmit={() => void openPlan()} brand={brand} busy={preparing}/></>}
        </div>
      </section>
      <section className="tg-onboarding-preview" aria-label="Map of your city"><TasteMap events={[]} preview city={brief.city} onSelect={() => {}} /></section>
    </main> : <>
      <header className="tg-header"><Brand onClick={() => setView('welcome')} /><span className="tg-header-divider" /><button className="tg-company-switch" aria-label="Edit company brief" title="Edit company brief" onClick={() => setView('setup')}><CompanyMark brand={brand} website={brief.website} /></button><div className="tg-header-actions"><button className="tg-approvals-button" data-waiting={approvals.pending.length > 0} aria-label={`Approvals, ${approvals.pending.length} waiting`} onClick={() => setShowApprovals(true)}><Inbox size={16} aria-hidden="true" /><b>Approvals</b><span>{approvals.pending.length}</span></button>{projects.active && <button className="tg-materials-button" aria-label="Materials" onClick={() => setShowMaterials(true)}><FileText size={16} aria-hidden="true" /><b>Materials</b></button>}<button className="tg-projects-button" aria-label={`Projects, ${projects.projects.length}`} onClick={() => setShowProjects(true)}><Layers size={16} aria-hidden="true" /><b>Projects</b><span>{projects.projects.length}</span></button><button className="tg-crew-button" onClick={() => setShowTeam(true)}><span className="tg-crew-stack" aria-hidden="true">{TEAM_MEMBERS.map(member => <img key={member.id} src={member.photo} width={25} height={25} alt=""/>)}</span>Your crew{team.running && <span className="tg-team-dot is-working" />}</button></div></header>
      <main id="tg-main" className="tg-workspace" data-collapsed={panelCollapsed} style={{ '--tg-sidebar': `${panelCollapsed ? 64 : panelWidth}px` } as React.CSSProperties}><aside className="tg-plan-panel"><div className="tg-plan-heading"><div><h1>Your event plan.</h1><p>{brief.goal}</p></div><button className="tg-panel-toggle" aria-label={panelCollapsed ? 'Expand event list' : 'Collapse event list'} onClick={() => setPanelCollapsed(!panelCollapsed)}>{panelCollapsed ? <PanelLeftOpen size={17}/> : <PanelLeftClose size={17}/>}</button></div>{hasBrief && windowHasPassed(brief) && <div className="tg-stage-bar tg-start-project" role="status"><p>Your planning window ended on {new Date(`${brief.to}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}. Update the dates so your team looks at events that are still ahead.</p><button className="tg-secondary tg-full" onClick={() => setView('setup')}>Update dates</button></div>}{projects.active && <ProjectStageBar summary={projects.active} onOpen={() => setShowProjects(true)} onReport={() => setShowReport(true)} />}{!projects.active && <div className="tg-stage-bar tg-start-project"><p>Projects run your team one stage at a time: find events to sponsor, or plan your own.</p><button className="tg-primary tg-full" onClick={() => setShowProjects(true)}>Start a project<Plus size={15} aria-hidden="true" /></button></div>}<div className="tg-list-tabs">{(['all', 'host', 'sponsor'] as Filter[]).map(value => <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{value === 'all' ? 'For you' : value === 'host' ? 'Host' : 'Sponsor'}<span>{team.workspace?.opportunities.filter(e => value === 'all' || e.action === value).length ?? 0}</span></button>)}</div>
        <div className="tg-event-list">{teamOpportunities.map(item => <TeamCard key={item.id} opportunity={item} draft={team.workspace?.drafts.find(draft => draft.opportunityId === item.id)} brand={brand} facts={eventInfo.get(item.id)?.facts} match={eventInfo.get(item.id)?.match} onClick={() => setSelectedId(item.id)} />)}{teamOpportunities.length === 0 && <div className="tg-empty-plan"><span className="tg-empty-orbit"><i/><i/><i/></span><h3>{team.running || preparing ? 'Shaping your first event…' : 'Let’s make something happen.'}</h3><p>{team.running || preparing ? 'Your first idea appears as soon as it’s ready. You can leave this open while the team works.' : 'An event of your own. A better plan. The right partnership.'}</p><button className="tg-primary" disabled={preparing} onClick={() => team.running ? setShowTeam(true) : void openPlan()}>{preparing ? 'Opening your plan…' : team.running ? 'See progress' : 'Start my plan'}</button></div>}{filter !== 'host' && <DiscoveredEventList events={(team.workspace?.discoveredEvents ?? []).filter(item => !search || `${item.title} ${item.city ?? ''}`.toLowerCase().includes(search.toLowerCase()))} planned={team.workspace?.opportunities ?? []} selectedId={selectedId} onSelect={id => setSelectedId(id)} />}</div>
      </aside><div className="tg-panel-resizer" role="separator" aria-label="Resize event list" aria-orientation="vertical" aria-valuenow={panelWidth} aria-valuemin={320} aria-valuemax={620} tabIndex={0} onKeyDown={e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); setPanelWidth(width => Math.max(320, Math.min(620, width + (e.key === 'ArrowRight' ? 24 : -24)))); } }} onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); setPanelCollapsed(false); }} onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setPanelWidth(Math.max(320, Math.min(620, e.clientX))); }} onPointerUp={e => e.currentTarget.releasePointerCapture(e.pointerId)}/><section className="tg-map-area" aria-label="Your event map"><TasteMap events={mappedEvents} selectedId={selectedId} onSelect={id => setSelectedId(id)} world={world} city={brief.city} /><div className="tg-map-topbar"><div className="tg-map-toolbar"><button aria-pressed={!world} className="tg-toolbar-city" onClick={() => setWorld(false)}><MapPin size={15}/>{brief.city}</button><button aria-pressed={world} aria-label="Show worldwide opportunities" title="Worldwide" onClick={() => setWorld(!world)}><Globe2 size={16}/></button><span className="tg-toolbar-rule"/><Search size={15}/><input aria-label="Search your event plan" placeholder="Search your plan" value={search} onChange={e => setSearch(e.target.value)}/>{search && <button aria-label="Clear search" onClick={() => setSearch('')}><X size={14}/></button>}</div></div><div className="tg-prompt-dock"><AgentQuestions questions={activity.questions} onAnswered={() => { void team.refresh(); void projects.refresh(); }} /><AgentTaskBar activity={activity} onOpen={openActivity} />{responseText && <div className="tg-answer" role="status"><div><span className="tg-answer-mark">G</span><strong>Your event team</strong><button aria-label="Close response" onClick={() => { setAnswer(''); team.clearAnswer(); team.clearError(); }}><X size={14} /></button></div><p>{responseText}</p><button className="tg-text-button" onClick={() => setShowTeam(true)}>See team activity</button></div>}<div className="tg-prompt-suggestions">{['Create an event', 'Find a sponsorship', 'Improve my plan'].map(suggestion => <button key={suggestion} disabled={team.running} onClick={() => ask(suggestion)}>{suggestion}</button>)}</div><form className={`tg-prompt ${promptExpanded ? 'is-expanded' : ''}`} onSubmit={e => { e.preventDefault(); ask(prompt); }}><textarea aria-label="Ask about your event plan" rows={promptExpanded ? 4 : 1} placeholder="Ask your event team…" value={prompt} onChange={e => setPrompt(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(prompt); } }}/><button className="tg-expand-prompt" type="button" aria-label={promptExpanded ? 'Collapse prompt' : 'Expand prompt'} onClick={() => setPromptExpanded(!promptExpanded)}><Maximize2 size={14}/></button><button type="submit" aria-label="Send prompt" disabled={!prompt.trim() || team.running}><ArrowUp size={19} /></button></form></div></section></main>
    </>}
    {selectedRemote && selectedRemote.action !== 'host' && eventInfo.get(selectedRemote.id) && <Dialog centered title={selectedRemote.title} onClose={() => setSelectedId(undefined)}><EventCard key={selectedRemote.id} opportunity={selectedRemote} facts={eventInfo.get(selectedRemote.id)!.facts} match={eventInfo.get(selectedRemote.id)!.match} onAction={(action, id) => team.runEventAction(action, id, projects.activeId)} onOpenApprovals={() => { setSelectedId(undefined); setShowApprovals(true); }} activeRoles={activity.active.filter(item => item.opportunityId === selectedRemote.id).map(item => item.role)} /></Dialog>}{selectedRemote && selectedRemote.action === 'host' && <Dialog centered title={selectedRemote.title} onClose={() => setSelectedId(undefined)}><TeamDetails key={`${selectedRemote.id}:${remoteDraft?.version ?? 0}`} opportunity={selectedRemote} draft={remoteDraft} brand={brand} previewUrl={remoteOutput.previewUrl} outreach={remoteOutput.outreach} onSave={team.saveRecord} onAsk={team.askTeam} onAction={(action, id) => team.runEventAction(action, id, projects.activeId)} onOpenApprovals={() => { setSelectedId(undefined); setShowApprovals(true); }} activeRoles={activity.active.filter(item => item.opportunityId === selectedRemote.id).map(item => item.role)} /></Dialog>}
    {showTeam && <Dialog title="Your event team" onClose={() => setShowTeam(false)}><TeamActivity workspace={team.workspace} brand={brand} brandLookupOff={team.brandLookupOff} projectId={projects.activeId} onRetry={() => { void team.retryRun().catch(error => setMessage(error.message)); }} /></Dialog>}
    {showReport && projects.active && <Dialog title="Post-event report" onClose={() => setShowReport(false)}><ProjectReportView projectId={projects.active.project.id} /></Dialog>}{showMaterials && projects.active && <Dialog title="Materials" onClose={() => setShowMaterials(false)}><MaterialsPanel projectId={projects.active.project.id} /></Dialog>}{showApprovals && <Dialog title="Approvals" onClose={() => setShowApprovals(false)}><ApprovalInbox approvals={approvals.approvals} courseMode={approvals.courseMode} error={approvals.error} onDecide={approvals.decide} onRevise={approvals.revise} /></Dialog>}{showProjects && <Dialog title="Your projects" onClose={() => setShowProjects(false)}><ProjectList projects={projects.projects} activeId={projects.activeId} onSelect={id => { projects.setActiveId(id); setShowProjects(false); }} onCreate={createProject} onUpdate={projects.update} onControl={async (id, action, stage) => { const cancelled = await projects.control(id, action, stage); void team.refresh(); return cancelled; }} onDelete={projects.remove} /></Dialog>}
    {message && <div className="tg-toast" role="status"><Check size={15} />{message}</div>}
  </div>;
}
