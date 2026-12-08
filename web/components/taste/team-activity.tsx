'use client';

import { useState } from 'react';
import type { WorkspaceSnapshot } from '@/lib/contracts/agent-workspace';
import type { CompanyBrand } from '@/lib/contracts/company-brand';

export const TEAM_MEMBERS = [
  { id: 'lead', name: 'Noa', description: 'Event direction', photo: '/agents/noa.png' },
  { id: 'scout', name: 'Atlas', description: 'Events & places', photo: '/agents/atlas.png' },
  { id: 'partnerships', name: 'June', description: 'Partners & sponsors', photo: '/agents/june.png' },
  { id: 'producer', name: 'Ari', description: 'The experience, with Taste', photo: '/agents/ari.png' },
];

function modelStatus(workspace: WorkspaceSnapshot | null): string {
  const provider = workspace?.provider ?? 'brainbase';
  if (provider === 'stub') return 'Stub model · no research';
  if (provider === 'anthropic') return workspace?.modelConfigured ? 'Anthropic API configured' : 'Anthropic API unavailable';
  const names = { brainbase: 'Brainbase', openrouter: 'OpenRouter', 'claude-agent-sdk': 'Claude', auto: 'Claude + OpenRouter' };
  return `${names[provider]} ${workspace?.modelConfigured ? 'connected' : 'unavailable'}`;
}

export function TeamActivity({ workspace, brand, brandLookupOff = false, onRetry, projectId = null }: { workspace: WorkspaceSnapshot | null; brand: CompanyBrand | null; brandLookupOff?: boolean; onRetry: () => void; projectId?: string | null }) {
  const [scope, setScope] = useState<'project' | 'all'>('project');
  // With a project in focus, show that project's latest run and its whole timeline; otherwise the latest run.
  const byProject = Boolean(projectId) && scope === 'project';
  const projectRuns = workspace?.runs.filter(run => run.projectId === projectId) ?? [];
  const latestRun = byProject ? projectRuns[0] : workspace?.runs[0];
  const projectRunIds = new Set(projectRuns.map(run => run.id));
  const tasks = workspace?.tasks.filter(task => task.runId === latestRun?.id) ?? [];
  const events = workspace?.events.filter(event => byProject ? projectRunIds.has(event.runId) : event.runId === latestRun?.id) ?? [];
  const prepared = events.some(event => event.kind === 'demo.loaded');
  return <div className="tg-team-panel">
    <span className="tg-overline">Your team</span><h2>Behind your next event.</h2>
    <p className="tg-team-intro">{prepared ? 'Your AI team. This demo includes their completed work.' : 'Your AI team. Ideas, research, partnerships and production.'}</p>
    {projectId && <div className="tg-activity-scope" role="group" aria-label="Activity shown">
      <button aria-pressed={scope === 'project'} onClick={() => setScope('project')}>This project</button>
      <button aria-pressed={scope === 'all'} onClick={() => setScope('all')}>Everything</button>
    </div>}
    <div className="tg-agent-grid">{TEAM_MEMBERS.map(role => {
      const task = tasks.find(item => item.assignedRole === role.id);
      const result = task?.result as { outcome?: { summary?: string } } | null;
      const state = task?.status ?? 'ready';
      const thread = events.findLast(event => event.role === role.id && ['brainbase.started', 'brainbase.archived'].includes(event.kind));
      return <section className="tg-agent" key={role.id} data-status={state}>
        <div><img className="tg-agent-avatar" src={role.photo} width={44} height={44} alt=""/><span><strong>{role.name}</strong><small>{role.description}</small></span><i className={`tg-agent-state tg-agent-state-${state}`}>{state === 'succeeded' ? 'Done' : state === 'running' ? 'Working' : state === 'queued' ? 'Up next' : state === 'ready' ? 'Ready' : state.replaceAll('_', ' ')}</i></div>
        {task && <details className="tg-agent-work"><summary>{state === 'succeeded' ? 'View work' : 'Current task'}</summary><p>{result?.outcome?.summary ?? task.objective}</p>{typeof thread?.metadata.threadId === 'string' && <code>Brainbase · {thread.metadata.threadId}</code>}</details>}
      </section>;
    })}</div>
    <div className="tg-connections"><span><i data-pending={workspace?.provider === 'anthropic' && !workspace.modelConfigured}/>{modelStatus(workspace)}</span><span><i data-pending={brand?.status !== 'completed'}/>{brandLookupOff && !brand ? 'Brand look-up off' : `Taste ${brand?.status === 'completed' ? 'brand ready' : brand?.status === 'pending' ? 'reading brand' : 'waiting for website'}`}</span></div>
    {latestRun?.status === 'failed' && <div className="tg-team-error"><p>{latestRun.error || 'A task could not finish.'}</p><button className="tg-primary" onClick={onRetry}>Try again</button></div>}
    {byProject && events.length === 0 && <p className="tg-team-history">No activity for this project yet.</p>}
    {events.length > 0 && <details className="tg-team-history" open={byProject}><summary>Activity</summary><div className="tg-team-timeline">{events.slice(byProject ? -30 : -12).reverse().map(event => <div key={event.id} data-kind={event.kind}><time>{new Date(event.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time><p>{event.message}</p></div>)}</div></details>}
  </div>;
}
