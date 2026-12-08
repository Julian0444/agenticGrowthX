'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent, createContext, useContext } from 'react';
import { ArrowDownToLine, ArrowLeft, ArrowUp, Check, Copy, ExternalLink, FileText, Globe2, Inbox, Layers, MapPin, X, Search, PanelLeftClose, PanelLeftOpen, Maximize2, Plus } from 'lucide-react';
import Link from 'next/link';
import { budgetRange, CHECKED_AT, compactBudget, dollars, draftMarkdown, eventDraft, RECOMMENDED_IDS, TASTE_OPPORTUNITIES as opportunities, type EventDraft, type TasteOpportunity } from '@/lib/demo/taste-labs';
import { EventCover, TasteMap } from './taste-map';
import { TeamCard, TeamDetails, teamOutput } from './team-results';
import { BriefForm } from './brief-form';
import { DEFAULT_BRIEF, briefFromSaved, upcomingWindow, type TeamBrief } from '@/lib/contracts/event-brief';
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
import type { CompanyBrand, EventDesignBrief } from '@/lib/contracts/company-brand';
const BrandContext = createContext<CompanyBrand | null>(null);

type Brief = TeamBrief;
type Filter = 'all' | 'host' | 'sponsor';
const defaultBrief = DEFAULT_BRIEF;
const BRIEF_KEY = 'growthx:taste-brief:v2';
const DRAFTS_KEY = 'growthx:taste-drafts:v1';
const START_PROJECT = 'Start this project: review the brief against the current stage, check its exit criteria, and move the project forward only when they are met. Keep unknown costs and dates unknown.';
const TASTE_LOGO = 'https://cdn.prod.website-files.com/6a1d5baf94efef5f7c435fc3/6a306ae79b1ce1b28e27e16b_5b4c828c6dbacad50282c2cdc22e9af0_taste_Logo.svg';
function CompanyLogo() { const brand = useContext(BrandContext); return <img className="tg-company-logo" src={brand?.logoUrl ?? TASTE_LOGO} alt={brand?.name ?? "Taste Labs"} />; }

function portfolioFor(brief: Brief) {
  const ids = brief.goal === 'Partnerships' ? ['aie-code', 'brand-build-lab', 'builders-table'] : brief.goal === 'Community' ? ['prototype-salon', 'brand-build-lab', 'aie-code'] : RECOMMENDED_IDS;
  let remaining = Number(brief.budget);
  return ids.flatMap(id => { const event = opportunities.find(item => item.id === id)!; const cost = budgetRange(event).high + (event.feeCap ?? 0); if (cost > remaining) return []; remaining -= cost; return [event]; });
}

function Brand({ onClick }: { onClick: () => void }) {
  return <button className="tg-brand" onClick={onClick} aria-label="GrowthX home"><span className="tg-brand-icon"><span /><span /><span /></span>GrowthX</button>;
}
function Kind({ event }: { event: TasteOpportunity }) {
  return <span className={`tg-kind tg-kind-${event.kind}`}><i />{event.kind === 'host' ? 'Event draft' : 'Sponsorship'}</span>;
}
function Dialog({ title, children, onClose, wide = false, centered = false }: { title: string; children: React.ReactNode; onClose: () => void; wide?: boolean; centered?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className={`tg-dialog ${wide ? 'tg-dialog-wide' : ''} ${centered ? 'tg-dialog-center' : ''}`} aria-label={title} onCancel={onClose} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="tg-dialog-inner"><button className="tg-close" aria-label="Close details" onClick={onClose}><X size={18} /></button>{children}</div>
  </dialog>;
}

function OpportunityDetail({ event, draft, onDraft, onClose, previewUrl, outreach }: { event: TasteOpportunity; draft?: EventDraft; onDraft: (draft: EventDraft) => void; onClose: () => void; previewUrl?: string; outreach?: string }) {
  const [section, setSection] = useState('Plan');
  const [feedback, setFeedback] = useState('');
  const [design, setDesign] = useState<{ design: EventDesignBrief; previewUrl: string; brand: CompanyBrand } | null>(null);
  const [designing, setDesigning] = useState(false);
  async function prepareDesign() {
    if (!draft) return; setDesigning(true); setFeedback('');
    try { const response = await fetch('/api/event-design', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eventId: event.id, draft }) }); const data = await response.json(); if (!response.ok) throw new Error(data.error); setDesign(data); setFeedback('Your branded event preview is ready.'); } catch (error) { setFeedback(error instanceof Error ? error.message : 'The event design could not be prepared.'); } finally { setDesigning(false); }
  }
  const costs = budgetRange(event);
  const text = draft ? draftMarkdown(event, draft) : outreach ?? event.outreach ?? `Hi ${event.title} team,\n\nWe are exploring a Taste Labs partnership. ${event.recommendation}\n\nCould you share available formats, included passes, production deadlines and an all-inclusive quote? This inquiry is a draft and does not commit Taste Labs to a purchase.`;
  async function copy(value: string) { try { await navigator.clipboard.writeText(value); setFeedback('Copied to clipboard.'); } catch { setFeedback('Clipboard unavailable. Download the draft instead.'); } }
  function download() {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = `${event.id}-draft.md`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <Dialog title={event.title} onClose={onClose}>
    <EventCover event={event} className="tg-detail-cover" />
    <div className="tg-detail-heading"><Kind event={event} /><h2>{event.title}</h2><p>{event.subtitle}</p><div className="tg-detail-meta"><span>{event.dateLabel}</span><span><MapPin size={13} />{event.city}</span></div></div>
    <div className="tg-detail-tabs">{['Plan', 'Budget', 'Sources', ...(draft ? ['Draft'] : ['Outreach'])].map(name => <button key={name} aria-pressed={section === name} onClick={() => setSection(name)}>{name}</button>)}</div>
    <div className="tg-detail-body">
      {feedback && <p className="tg-inline-status" role="status">{feedback}</p>}
      {section === 'Plan' && <>
        <div className="tg-recommendation"><span>Our recommendation</span><h3>{event.decision}</h3><p>{event.recommendation}</p></div>
        <div className="tg-facts"><div><span>Who it’s for</span><p>{event.audience}</p></div><div><span>Format</span><p>{event.format}</p></div><div><span>Place</span><p>{event.venue}</p></div><div><span>Cash estimate</span><p>{compactBudget(event)}</p></div></div>
        <h3>Why this fits Taste</h3><ul>{event.rationale.map(item => <li key={item}>{item}</li>)}</ul>
        <h3>{event.kind === 'host' ? 'The evening, planned' : 'Activation plan'}</h3><div className="tg-agenda">{event.agenda.map(item => <div key={item.time}><time>{item.time}</time><p>{item.activity}</p></div>)}</div>
        <h3>What to measure</h3><ul>{event.outcomes.map(item => <li key={item}>{item}</li>)}</ul>
        <h3>Potential collaborators</h3><ul>{event.partners.map(item => <li key={item}>{item}</li>)}</ul>
        <h3>Next steps</h3><ol>{event.nextSteps.map(item => <li key={item}>{item}</li>)}</ol>
        <button className="tg-primary tg-full" onClick={() => setSection(draft ? 'Draft' : 'Outreach')}>{draft ? 'Edit event draft' : 'Prepare partnership inquiry'}</button>
      </>}
      {section === 'Budget' && <>
        <span className="tg-overline">Planning cash estimate · USD</span><div className="tg-budget-total">{dollars(costs.low)}–{dollars(costs.high)}</div><p className="tg-muted">Includes a 15% contingency. {event.kind === 'sponsor' ? 'Sponsorship fee is additional and requires a quote.' : 'Allowances for planning; venue and suppliers have not quoted.'}</p>
        <div className="tg-budget-lines">{event.budget.map(line => <div key={line.label}><div><strong>{line.label}</strong><span>{dollars(line.low)}–{dollars(line.high)}</span></div><p>{line.basis}</p></div>)}<div><div><strong>Contingency · 15%</strong><span>{dollars(costs.contingencyLow)}–{dollars(costs.contingencyHigh)}</span></div></div></div>
        {event.feeCap && <div className="tg-recommendation"><span>Proposed negotiation ceiling</span><h3>{dollars(event.feeCap)} sponsor fee</h3><p>A spending limit to discuss, not an organizer quote. Decline if the package does not deliver the proposed activation.</p></div>}
        {event.ticketNote && <p className="tg-note">{event.ticketNote}</p>}
        <h3>Team time</h3><p>{event.laborHours} staff hours. At an assumed $75/hour, that is {dollars(event.laborHours * 75)} in internal time, separate from cash spend.</p>
        <h3>Still to confirm</h3><ul>{event.unknowns.map(item => <li key={item}>{item}</li>)}</ul>
      </>}
      {section === 'Sources' && <><span className="tg-overline">Reviewed {CHECKED_AT}</span><h3>What this recommendation is based on</h3>{event.sources.map(source => <a className="tg-source" key={source.url} href={source.url} target="_blank" rel="noreferrer"><strong>{source.title}<ExternalLink size={14} /></strong><p>{source.supports}</p></a>)}<p className="tg-note">{event.locationNote}</p><p className="tg-note">Cover: {event.imageCredit}.</p><h3>Unconfirmed</h3><ul>{event.unknowns.map(item => <li key={item}>{item}</li>)}</ul></>}
      {section === 'Draft' && draft && <><div className="tg-draft-status"><span><FileText size={14} /> Unpublished draft</span><span>Autosaved on this device</span></div><p className="tg-muted">Make it yours. Dates and venue are proposals until confirmed.</p><div className="tg-draft-form">{(['title', 'description', 'date', 'time', 'venue', 'audience', 'capacity'] as const).map(key => <label key={key}>{({ title: 'Event title', description: 'Description', date: 'Proposed date', time: 'Time', venue: 'Venue', audience: 'Audience', capacity: 'Guest capacity' })[key]}{key === 'description' ? <textarea rows={9} value={draft[key]} onChange={e => onDraft({ ...draft, [key]: e.target.value })} /> : <input type={key === 'date' ? 'date' : key === 'capacity' ? 'number' : 'text'} min={key === 'capacity' ? 1 : undefined} value={draft[key]} onChange={e => onDraft({ ...draft, [key]: e.target.value })} />}</label>)}</div><div className="tg-design-action"><button className="tg-primary tg-full" onClick={prepareDesign} disabled={designing}>{designing ? 'Preparing your event…' : 'Design with Taste'}<CompanyLogo /></button>{(design?.previewUrl || previewUrl) && <a className="tg-secondary tg-full" href={design?.previewUrl ?? previewUrl} target="_blank" rel="noreferrer">Open event preview</a>}</div><div className="tg-draft-actions"><button className="tg-secondary" onClick={() => copy(`${draft.title}\n\n${draft.description}\n\nProposed: ${draft.date}, ${draft.time}\n${draft.venue}\nFor: ${draft.audience}\nCapacity: ${draft.capacity}`)}><Copy size={15} />Copy for Luma</button><button className="tg-secondary" onClick={download}><ArrowDownToLine size={15} />Download brief</button></div><p className="tg-note">Copy into Luma when ready. Nothing has been published or booked.</p></>}
      {section === 'Outreach' && <><h3>Partnership inquiry</h3><p className="tg-muted">A draft for the organizer. Nothing has been sent.</p><pre className="tg-outreach">{text}</pre><div className="tg-draft-actions"><button className="tg-primary" onClick={() => copy(text)}><Copy size={15} />Copy inquiry</button><button className="tg-secondary" onClick={download}><ArrowDownToLine size={15} />Download</button></div></>}
    </div>
  </Dialog>;
}

function Analysis({ onClose, brief }: { onClose: () => void; brief: Brief }) {
  const portfolio = portfolioFor(brief);
  const budget = Number(brief.budget);
  const total = portfolio.reduce((sum, event) => sum + budgetRange(event).high + (event.feeCap ?? 0), 0);
  const hours = portfolio.reduce((sum, event) => sum + event.laborHours, 0);
  const includesSponsor = portfolio.some(event => event.kind === 'sponsor');
  return <Dialog title="Taste Labs strategy" onClose={onClose} wide>
    <div className="tg-analysis"><span className="tg-overline">Taste Labs · October–November 2026</span><h2>Start with the builders.<br />Keep the first plan in SF.</h2><p className="tg-analysis-lede">{brief.goal === 'Partnerships' ? 'Prioritize access to agent builders and a focused room for deeper product conversations.' : 'Small, hands-on events to learn what people need. Add a focused partnership when the budget supports it.'}</p>
      <div className="tg-analysis-grid"><div><h3>What Taste does</h3><p>A research and infrastructure company working on subjective domains, starting with design. Its Brand API brings brand context, style search and verification into AI workflows.</p><a href="https://tastelabs.com/api" target="_blank" rel="noreferrer">Brand API </a></div><div><h3>Who belongs in the room</h3><p>{brief.audience}</p><p className="tg-note">Your brief. The original audience suggestion is based on Taste’s public product and research pages.</p></div></div>
      <h3>The recommended sequence</h3><div className="tg-portfolio">{portfolio.map((event, i) => { return <div key={event.id}><span className="tg-sequence">{i + 1}</span><div><strong>{event.title}</strong><p>{event.dateLabel} · {event.kind === 'host' ? 'Own the experience' : 'Reach agent builders'}</p></div><b>{dollars(budgetRange(event).high + (event.feeCap ?? 0))}</b></div>; })}</div>
      <div className="tg-portfolio-total"><div><span>Cash ceiling for this scenario</span><strong>{dollars(total)}</strong></div><p>High estimates with 15% operating contingency.{includesSponsor ? ' Includes a proposed $6,000 Code fee ceiling; the organizer’s quote is still needed.' : ' No sponsorship fee included.'} Against your {dollars(budget)} budget: {dollars(budget - total)} remains.</p></div>
      <p className="tg-note">{hours} staff hours are separate: {dollars(hours * 75)} at an assumed $75/hour.{includesSponsor ? ' Code admission and passes must fit the package ceiling or the plan needs revision.' : ' Keep sponsorships as inquiries until quoted.'} These are planning estimates.</p>
      <h3>Why not sponsor everything?</h3><div className="tg-analysis-grid"><div><h4>Vercel Ship is an alternative</h4><p>Strong product fit, but a shorter production window. Ask for terms and compare with Code. Ship and Disrupt overlap on October 15.</p></div><div><h4>Europe needs a separate objective</h4><p>Web Summit directly overlaps Code. Slush is more useful for founder relationships than developer activation. Add travel, staff time and six prearranged relevant meetings before considering either.</p></div></div>
      <h3>The go / no-go decisions</h3><ul><li>Book an owned event only after venue, staffing and qualified RSVPs are confirmed.</li><li>Buy a sponsor package only with a practical activation, clear pass terms and consent-based follow-up.</li><li>For a smaller budget, host the workshop first. Keep sponsorship as an inquiry until quoted.</li><li>No existing Taste event calendar was verified. The three owned events are new proposals; no current event has been invented.</li></ul>
      <a className="tg-secondary" href="/taste/taste-labs-event-plan.md" download><ArrowDownToLine size={15} />Download full research & costs</a><p className="tg-note">Sources reviewed {CHECKED_AT}. Recommendations are a researched demo, not a live scan of every event.</p>
    </div>
  </Dialog>;
}

export function TasteWorkspace({ preparedDemo = false }: { preparedDemo?: boolean }) {
  const team = useEventTeam(preparedDemo);
  // Projects are for real workspaces; the prepared demo stays a fixed example.
  const projects = useProjects(!preparedDemo, Boolean(team.workspace), team.running);
  const [showProjects, setShowProjects] = useState(false);
  const [showApprovals, setShowApprovals] = useState(false);
  const [showReport, setShowReport] = useState(false);
  const [showMaterials, setShowMaterials] = useState(false);
  const approvals = useApprovals(!preparedDemo, Boolean(team.workspace), team.running || showApprovals);
  const [view, setView] = useState<'welcome' | 'setup' | 'plan'>(preparedDemo ? 'plan' : 'welcome');
  const [brief, setBrief] = useState<Brief>(() => preparedDemo ? defaultBrief : { ...defaultBrief, ...upcomingWindow(), website: '', audience: '' });
  const [hasBrief, setHasBrief] = useState(preparedDemo);
  const [edits, setEdits] = useState<Record<string, EventDraft>>({});
  const [filter, setFilter] = useState<Filter>('all');
  const [world, setWorld] = useState(false);
  const [search, setSearch] = useState('');
  const [panelWidth, setPanelWidth] = useState(384);
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [analysis, setAnalysis] = useState(false);
  const [showTeam, setShowTeam] = useState(false);
  const [message, setMessage] = useState('');
  const [prompt, setPrompt] = useState('');
  const [answer, setAnswer] = useState('');
  const [budgetOnly, setBudgetOnly] = useState(false);
  const [siteError, setSiteError] = useState('');
  const [brandNote, setBrandNote] = useState('');
  const starting = useRef(false);
  const [preparing, setPreparing] = useState(false);
  const responseText = answer || team.error || team.answer;
  // Restore the saved brief once, the first time the workspace snapshot arrives.
  // Adjusting state during render avoids a cascading render from an effect.
  const [restored, setRestored] = useState(false);
  if (!restored && team.workspace) {
    setRestored(true);
    if (team.workspace.latestBrief) { setBrief(briefFromSaved(team.workspace.latestBrief)); setHasBrief(true); setView('plan'); }
  }
  useEffect(() => {
    // Hydrate the browser-only draft cache after the server-rendered welcome screen.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    try { const saved = JSON.parse(localStorage.getItem(BRIEF_KEY) ?? 'null'); if (!preparedDemo && saved && typeof saved.website === 'string' && typeof saved.budget === 'string') { setBrief({ ...defaultBrief, ...saved }); setHasBrief(true); } const savedDrafts = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? '{}'); if (savedDrafts && typeof savedDrafts === 'object' && !Array.isArray(savedDrafts)) setEdits(savedDrafts); } catch { /* Use the editable default brief when local storage is unavailable. */ }
  }, [preparedDemo]);
  useEffect(() => { if (!message) return; const timer = setTimeout(() => setMessage(''), 3200); return () => clearTimeout(timer); }, [message]);
  const selected = opportunities.find(event => event.id === selectedId);
  const selectedOutput = teamOutput(team.workspace, team.mapping[selectedId ?? '']);
  const selectedRemote = team.workspace?.opportunities.find(item => item.id === selectedId);
  const remoteDraft = team.workspace?.drafts.find(draft => draft.opportunityId === selectedRemote?.id);
  const remoteOutput = teamOutput(team.workspace, selectedRemote?.id);
  // What each agent is doing; clicking one opens what it is working on.
  const activity = useAgentActivity(!preparedDemo && Boolean(team.workspace));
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
  function currentDraft(event: TasteOpportunity): EventDraft | undefined {
    const base = eventDraft(event, edits);
    if (!base || team.editing.includes(event.id)) return base;
    const record = team.workspace?.drafts.find(draft => draft.opportunityId === team.mapping[event.id]);
    if (!record) return base;
    return { ...base, ...record.fields.proposedDetails, title: record.fields.title, description: record.fields.description, audience: record.fields.audience };
  }
  function currentEvent(event: TasteOpportunity): TasteOpportunity {
    const item = team.workspace?.opportunities.find(value => value.id === team.mapping[event.id]);
    const draft = team.workspace?.drafts.find(value => value.opportunityId === item?.id);
    return { ...event, ...(item && item.updatedAt !== item.createdAt ? { reason: item.rationale, recommendation: item.rationale } : {}), ...(draft && draft.version > 1 ? { title: draft.fields.title, audience: draft.fields.audience, format: draft.fields.format } : {}) };
  }
  const previewEvents = opportunities.filter(event => RECOMMENDED_IDS.includes(event.id));
  function updateDraft(draft: EventDraft) { if (!selected) return; const next = { ...edits, [selected.id]: draft }; setEdits(next); team.saveDraft(selected, draft); try { localStorage.setItem(DRAFTS_KEY, JSON.stringify(next)); } catch { setMessage('Draft stays open, but could not be saved on this device. Download a copy.'); } }
  function continueOnboarding(event?: FormEvent) {
    event?.preventDefault();
    try {
      const url = new URL(brief.website.includes('://') ? brief.website : `https://${brief.website}`);
      if (!['https:', 'http:'].includes(url.protocol) || !url.hostname.includes('.')) throw new Error();
      setSiteError(''); setBrandNote(''); setView('setup');
      // Brand look-up (logo and colors) is optional: without a Taste key it is off, and nothing else depends on it.
      void team.extractBrand(brief.website).catch(error => {
        if (/not configured/i.test(error.message)) setBrandNote('Brand look-up (logo and colors) is off on this server. Everything else works; fill in your brief.');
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
      await team.askTeam('First analyze the company brand with saveBrandAnalysis: product, audience, positioning and event strategy. Consider every optional preference in our brief, including existing events, success metric, guest count, formats, partners, atmosphere, access needs and notes. Then propose one original owned event, have Producer create an editable draft and a Taste-branded preview, then research relevant existing events and prepare one sponsorship approach. Use our brief and brand. Keep venue, date, capacity and budget assumptions explicit.');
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
  return <BrandContext.Provider value={team.brand}><div className="tg-app">
    <a className="tg-skip" href="#tg-main">Skip to content</a>
    {view !== 'plan' ? <main id="tg-main" className="tg-onboarding">
      <section className="tg-onboarding-left"><header><Brand onClick={() => setView('welcome')} />{hasBrief && <button className="tg-text-button" onClick={() => setView('plan')}>Open your plan</button>}</header>
        <div className="tg-onboarding-content">
          {view === 'welcome' ? <><h1>Make your next<br/>event matter.</h1><p className="tg-welcome-copy">Your brand. A plan worth bringing people together for.</p><form onSubmit={continueOnboarding}><label htmlFor="company-site">Your company website</label><div className="tg-website-field"><Globe2 size={18} /><input id="company-site" autoComplete="url" value={brief.website} onChange={e => { setBrief({ ...brief, website: e.target.value }); setSiteError(''); }} placeholder="yourcompany.com" required /></div>{siteError && <p className="tg-form-error" role="alert">{siteError}</p>}<button className="tg-primary tg-full" type="submit">Continue</button></form><a className="tg-demo-link" href="/demo">Explore the Taste Labs demo</a></> : <><button className="tg-back" onClick={() => setView('welcome')}><ArrowLeft size={15} />Back</button><span className="tg-step-label">Step 2 of 2 · Your brief</span><h1>Make it yours.</h1><p className="tg-welcome-copy">A few details to shape your event plan.</p>{siteError && <p className="tg-form-error" role="alert">{siteError}</p>}{brandNote && <p className="tg-note" role="status">{brandNote}</p>}<BriefForm brief={brief} onChange={setBrief} onSubmit={() => void openPlan()} brand={team.brand} busy={preparing}/></>}
        </div>
      </section>
      <section className="tg-onboarding-preview" aria-label="Example event plan for Taste Labs"><TasteMap events={previewEvents} preview onSelect={() => continueOnboarding()} /><div className="tg-preview-top"><span className="tg-preview-company"><CompanyLogo /><span className="tg-preview-dot">/</span>San Francisco</span><span className="tg-demo-badge">Example plan</span></div><div className="tg-preview-card"><div className="tg-preview-card-image"><EventCover event={opportunities[0]} /><span>Proposed for Taste Labs</span></div><div className="tg-preview-card-content"><Kind event={opportunities[0]} /><h3>From brand to build</h3><p>A hands-on evening for people building AI.</p><div><span>Oct 22 · San Francisco</span><span>24 guests</span></div></div></div><div className="tg-preview-legend"><span className="tg-host-dot" />Events to host<span className="tg-sponsor-dot" />Sponsorships</div></section>
    </main> : <>
      <header className="tg-header"><Brand onClick={() => setView('welcome')} /><span className="tg-header-divider" /><button className="tg-company-switch" aria-label="Edit company brief" title="Edit company brief" onClick={() => setView('setup')}><CompanyLogo /></button><div className="tg-header-actions">{!preparedDemo && <button className="tg-approvals-button" data-waiting={approvals.pending.length > 0} aria-label={`Approvals, ${approvals.pending.length} waiting`} onClick={() => setShowApprovals(true)}><Inbox size={16} aria-hidden="true" /><b>Approvals</b><span>{approvals.pending.length}</span></button>}{!preparedDemo && projects.active && <button className="tg-materials-button" aria-label="Materials" onClick={() => setShowMaterials(true)}><FileText size={16} aria-hidden="true" /><b>Materials</b></button>}{!preparedDemo && <button className="tg-projects-button" aria-label={`Projects, ${projects.projects.length}`} onClick={() => setShowProjects(true)}><Layers size={16} aria-hidden="true" /><b>Projects</b><span>{projects.projects.length}</span></button>}{!preparedDemo && <a className="tg-demo-pill" href="/demo">Demo · 3 events</a>}<button className="tg-crew-button" onClick={() => setShowTeam(true)}><span className="tg-crew-stack" aria-hidden="true">{TEAM_MEMBERS.map(member => <img key={member.id} src={member.photo} width={25} height={25} alt=""/>)}</span>Your crew{team.running && <span className="tg-team-dot is-working" />}</button></div></header>
      <main id="tg-main" className="tg-workspace" data-collapsed={panelCollapsed} style={{ '--tg-sidebar': `${panelCollapsed ? 64 : panelWidth}px` } as React.CSSProperties}><aside className="tg-plan-panel"><div className="tg-plan-heading"><div><h1>Your event plan.</h1><p>{preparedDemo ? 'Taste Labs demo' : brief.goal}</p></div><button className="tg-panel-toggle" aria-label={panelCollapsed ? 'Expand event list' : 'Collapse event list'} onClick={() => setPanelCollapsed(!panelCollapsed)}>{panelCollapsed ? <PanelLeftOpen size={17}/> : <PanelLeftClose size={17}/>}</button></div>{projects.active && <ProjectStageBar summary={projects.active} onOpen={() => setShowProjects(true)} onReport={() => setShowReport(true)} />}{!preparedDemo && !projects.active && <div className="tg-stage-bar tg-start-project"><p>Projects run your team one stage at a time: find events to sponsor, or plan your own.</p><button className="tg-primary tg-full" onClick={() => setShowProjects(true)}>Start a project<Plus size={15} aria-hidden="true" /></button></div>}{preparedDemo && <div className="tg-stage-bar tg-start-project"><p>This is a read-only demo. Projects and approvals live in your own plan.</p><Link className="tg-secondary tg-full" href="/">Start your own plan</Link></div>}<div className="tg-list-tabs">{(['all', 'host', 'sponsor'] as Filter[]).map(value => <button key={value} aria-pressed={filter === value} onClick={() => { setFilter(value); setBudgetOnly(false); }}>{value === 'all' ? 'For you' : value === 'host' ? 'Host' : 'Sponsor'}<span>{team.workspace?.opportunities.filter(e => value === 'all' || e.action === value).length ?? 0}</span></button>)}</div>
        <div className="tg-event-list">{teamOpportunities.map(item => <TeamCard key={item.id} opportunity={item} draft={team.workspace?.drafts.find(draft => draft.opportunityId === item.id)} brand={team.brand} facts={eventInfo.get(item.id)?.facts} match={eventInfo.get(item.id)?.match} onClick={() => setSelectedId(item.id)} />)}{teamOpportunities.length === 0 && <div className="tg-empty-plan"><span className="tg-empty-orbit"><i/><i/><i/></span><h3>{preparedDemo && !team.workspace ? 'Opening your demo…' : team.running || preparing ? 'Shaping your first event…' : 'Let’s make something happen.'}</h3><p>{preparedDemo && !team.workspace ? 'Your prepared events will appear here.' : team.running || preparing ? 'Your first idea appears as soon as it’s ready. You can leave this open while the team works.' : 'An event of your own. A better plan. The right partnership.'}</p><button className="tg-primary" disabled={preparing || (preparedDemo && !team.workspace)} onClick={() => team.running ? setShowTeam(true) : void openPlan()}>{preparing ? 'Opening your plan…' : team.running ? 'See progress' : 'Start my plan'}</button></div>}{filter !== 'host' && <DiscoveredEventList events={(team.workspace?.discoveredEvents ?? []).filter(item => !search || `${item.title} ${item.city ?? ''}`.toLowerCase().includes(search.toLowerCase()))} planned={team.workspace?.opportunities ?? []} selectedId={selectedId} onSelect={id => setSelectedId(id)} />}</div>
      </aside><div className="tg-panel-resizer" role="separator" aria-label="Resize event list" aria-orientation="vertical" aria-valuenow={panelWidth} aria-valuemin={320} aria-valuemax={620} tabIndex={0} onKeyDown={e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); setPanelWidth(width => Math.max(320, Math.min(620, width + (e.key === 'ArrowRight' ? 24 : -24)))); } }} onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); setPanelCollapsed(false); }} onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setPanelWidth(Math.max(320, Math.min(620, e.clientX))); }} onPointerUp={e => e.currentTarget.releasePointerCapture(e.pointerId)}/><section className="tg-map-area" aria-label="Your event map"><TasteMap events={mappedEvents} selectedId={selectedId} onSelect={id => setSelectedId(id)} world={world} city={brief.city} /><div className="tg-map-topbar"><div className="tg-map-toolbar"><button aria-pressed={!world} className="tg-toolbar-city" onClick={() => setWorld(false)}><MapPin size={15}/>{brief.city}</button><button aria-pressed={world} aria-label="Show worldwide opportunities" title="Worldwide" onClick={() => setWorld(!world)}><Globe2 size={16}/></button><span className="tg-toolbar-rule"/><Search size={15}/><input aria-label="Search your event plan" placeholder="Search your plan" value={search} onChange={e => setSearch(e.target.value)}/>{search && <button aria-label="Clear search" onClick={() => setSearch('')}><X size={14}/></button>}</div></div><div className="tg-prompt-dock">{!preparedDemo && <AgentQuestions questions={activity.questions} onAnswered={() => { void team.refresh(); void projects.refresh(); }} />}{!preparedDemo && <AgentTaskBar activity={activity} onOpen={openActivity} />}{responseText && <div className="tg-answer" role="status"><div><span className="tg-answer-mark">G</span><strong>Your event team</strong><button aria-label="Close response" onClick={() => { setAnswer(''); team.clearAnswer(); team.clearError(); }}><X size={14} /></button></div><p>{responseText}</p><button className="tg-text-button" onClick={() => setShowTeam(true)}>See team activity</button></div>}<div className="tg-prompt-suggestions">{['Create an event', 'Find a sponsorship', 'Improve my plan'].map(suggestion => <button key={suggestion} disabled={team.running} onClick={() => ask(suggestion)}>{suggestion}</button>)}</div><form className={`tg-prompt ${promptExpanded ? 'is-expanded' : ''}`} onSubmit={e => { e.preventDefault(); ask(prompt); }}><textarea aria-label="Ask about your event plan" rows={promptExpanded ? 4 : 1} placeholder="Ask your event team…" value={prompt} onChange={e => setPrompt(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(prompt); } }}/><button className="tg-expand-prompt" type="button" aria-label={promptExpanded ? 'Collapse prompt' : 'Expand prompt'} onClick={() => setPromptExpanded(!promptExpanded)}><Maximize2 size={14}/></button><button type="submit" aria-label="Send prompt" disabled={!prompt.trim() || team.running}><ArrowUp size={19} /></button></form></div></section></main>
    </>}
    {selected && <OpportunityDetail key={selected.id} event={currentEvent(selected)} draft={currentDraft(selected)} previewUrl={selectedOutput.previewUrl} outreach={selectedOutput.outreach} onDraft={updateDraft} onClose={() => setSelectedId(undefined)} />}
    {selectedRemote && !selected && selectedRemote.action !== 'host' && eventInfo.get(selectedRemote.id) && <Dialog centered title={selectedRemote.title} onClose={() => setSelectedId(undefined)}><EventCard key={selectedRemote.id} opportunity={selectedRemote} facts={eventInfo.get(selectedRemote.id)!.facts} match={eventInfo.get(selectedRemote.id)!.match} onAction={(action, id) => team.runEventAction(action, id, projects.activeId)} onOpenApprovals={() => { setSelectedId(undefined); setShowApprovals(true); }} activeRoles={activity.active.filter(item => item.opportunityId === selectedRemote.id).map(item => item.role)} /></Dialog>}{selectedRemote && !selected && selectedRemote.action === 'host' && <Dialog centered title={selectedRemote.title} onClose={() => setSelectedId(undefined)}><TeamDetails key={`${selectedRemote.id}:${remoteDraft?.version ?? 0}`} opportunity={selectedRemote} draft={remoteDraft} brand={team.brand} previewUrl={remoteOutput.previewUrl} outreach={remoteOutput.outreach} onSave={team.saveRecord} onAsk={team.askTeam} onAction={(action, id) => team.runEventAction(action, id, projects.activeId)} onOpenApprovals={() => { setSelectedId(undefined); setShowApprovals(true); }} activeRoles={activity.active.filter(item => item.opportunityId === selectedRemote.id).map(item => item.role)} /></Dialog>}
    {showTeam && <Dialog title="Your event team" onClose={() => setShowTeam(false)}><TeamActivity workspace={team.workspace} brand={team.brand} projectId={projects.activeId} onRetry={() => { void team.retryRun().catch(error => setMessage(error.message)); }} /></Dialog>}
    {showReport && projects.active && <Dialog title="Post-event report" onClose={() => setShowReport(false)}><ProjectReportView projectId={projects.active.project.id} /></Dialog>}{showMaterials && projects.active && <Dialog title="Materials" onClose={() => setShowMaterials(false)}><MaterialsPanel projectId={projects.active.project.id} /></Dialog>}{showApprovals && <Dialog title="Approvals" onClose={() => setShowApprovals(false)}><ApprovalInbox approvals={approvals.approvals} courseMode={approvals.courseMode} error={approvals.error} onDecide={approvals.decide} onRevise={approvals.revise} /></Dialog>}{showProjects && <Dialog title="Your projects" onClose={() => setShowProjects(false)}><ProjectList projects={projects.projects} activeId={projects.activeId} onSelect={id => { projects.setActiveId(id); setShowProjects(false); }} onCreate={createProject} onUpdate={projects.update} onControl={async (id, action, stage) => { const cancelled = await projects.control(id, action, stage); void team.refresh(); return cancelled; }} onDelete={projects.remove} /></Dialog>}
    {analysis && <Analysis onClose={() => setAnalysis(false)} brief={brief} />}
    {message && <div className="tg-toast" role="status"><Check size={15} />{message}</div>}
  </div></BrandContext.Provider>;
}
