'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { EventActionId } from '@/lib/contracts/event-actions';
import { brandForWebsite, websiteHost, type CompanyBrand } from '@/lib/contracts/company-brand';
import type { EventDraftFields, EventDraftRecord, WorkspaceSnapshot } from '@/lib/contracts/agent-workspace';
import type { TeamBrief } from '@/lib/contracts/event-brief';
async function api<T>(url: string, body?: unknown, method?: string): Promise<T> {
  const verb = method ?? (body ? 'POST' : 'GET');
  const liveUrl = verb === 'GET' ? `${url}${url.includes('?') ? '&' : '?'}_refresh=${Date.now()}` : url;
  const response = await fetch(liveUrl, { method: verb, cache: 'no-store', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'The event team could not complete that request.');
  return data as T;
}
const activeRunOf = (snapshot: WorkspaceSnapshot) => snapshot.runs.find(run => run.status === 'queued' || run.status === 'running');

export function useEventTeam() {
  const [workspace, setWorkspace] = useState<WorkspaceSnapshot | null>(null);
  const [brand, setBrand] = useState<CompanyBrand | null>(null);
  // False once the server says brand look-up is off; then the website is never sent for extraction.
  const brandLookup = useRef(true);
  const [brandLookupOff, setBrandLookupOff] = useState(false);
  const [error, setError] = useState('');
  const [running, setRunning] = useState(false);
  const [answer, setAnswer] = useState('');
  const ready = useRef<Promise<void> | null>(null);
  const activeRun = useRef<string | null>(null);
  const refresh = useCallback(async () => { const snapshot = await api<WorkspaceSnapshot>('/api/workspace'); setWorkspace(snapshot); return snapshot; }, []);
  const ensure = useCallback(() => {
    if (!ready.current) ready.current = api('/api/demo/session', {}).then(() => {}).catch(error => { ready.current = null; throw error; });
    return ready.current;
  }, []);
  useEffect(() => {
    let cancelled = false;
    void ensure().then(async () => {
      const [snapshot, branding] = await Promise.all([api<WorkspaceSnapshot>('/api/workspace'), api<{ brand: CompanyBrand | null; configured?: boolean }>('/api/brand')]);
      if (!cancelled) { brandLookup.current = branding.configured !== false; setBrandLookupOff(branding.configured === false); setWorkspace(snapshot); setBrand(branding.brand); const current = activeRunOf(snapshot); if (current) { activeRun.current = current.id; setRunning(true); } }
    }).catch(error => { if (!cancelled) setError(error.message); });
    return () => { cancelled = true; };
  }, [ensure]);
  useEffect(() => {
    if (brand?.status !== 'pending' && !running) return;
    const timer = setInterval(() => { void api<{ brand: CompanyBrand | null }>('/api/brand').then(result => setBrand(result.brand)).catch(error => setError(error.message)); }, 6000);
    return () => clearInterval(timer);
  }, [brand?.status, running]);
  /** The company's brand, or null when brand look-up is off on this server. */
  const extractBrand = useCallback(async (website: string): Promise<CompanyBrand | null> => {
    await ensure();
    if (!brandLookup.current) return null;
    const result = await api<{ brand: CompanyBrand | null; configured?: boolean }>('/api/brand', { website });
    if (result.configured === false) { brandLookup.current = false; setBrandLookupOff(true); }
    setBrand(result.brand);
    return result.brand;
  }, [ensure]);
  const saveBrief = useCallback(async (brief: TeamBrief) => {
    await ensure();
    const snapshot = await refresh();
    const host = websiteHost(brief.website);
    if (!host) throw new Error('Enter your company website.');
    const matchingBrand = brandForWebsite(brand, brief.website);
    await api('/api/briefs', { expectedVersion: snapshot.briefVersion, brief: { company: matchingBrand?.name || host, website: brief.website, objective: brief.goal === 'Partnerships' ? 'partnerships' : brief.goal === 'Community' ? 'feedback' : 'adoption', audience: brief.audience, topics: matchingBrand?.audience.join(', ') || brief.audience, geography: `${brief.city} first; worldwide alternatives when relevant`, from: brief.from, to: brief.to, preferences: brief.preferences, budget: brief.budget, currency: 'USD', constraints: 'Produce original event concepts, actionable sponsorship recommendations and editable event drafts. All owned dates, venues and costs are proposals. No sending, spending or public publishing.' } });
    return refresh();
  }, [ensure, refresh, brand]);
  const askTeam = useCallback(async (objective: string, opportunityId?: string, projectId?: string | null) => {
    await ensure();
    const snapshot = await refresh();
    if (!snapshot.latestBrief) throw new Error('Finish your brief to start the event team.');
    if (!snapshot.modelConfigured) throw new Error('No agent model is configured on this deployment yet.');
    const result = await api<{ run: { id: string } }>('/api/runs', { objective, opportunityId, projectId: projectId ?? undefined, idempotencyKey: crypto.randomUUID() });
    activeRun.current = result.run.id; setRunning(true); setError(''); setAnswer('');
  }, [ensure, refresh]);
  const runEventAction = useCallback(async (action: EventActionId, opportunityId: string, projectId?: string | null) => {
    await ensure();
    const snapshot = await refresh();
    if (!snapshot.modelConfigured) throw new Error('No agent model is configured on this deployment yet.');
    const result = await api<{ run: { id: string } }>('/api/runs', { action, opportunityId, projectId: projectId ?? undefined, idempotencyKey: crypto.randomUUID() });
    activeRun.current = result.run.id; setRunning(true); setError(''); setAnswer('');
  }, [ensure, refresh]);
  /** Follow whatever run is active now. A stage change, an approval or a schedule can start one without the user. */
  const follow = useCallback(async () => {
    const current = activeRunOf(await refresh());
    if (current) { activeRun.current = current.id; setRunning(true); }
  }, [refresh]);
  async function retryRun() {
    const run = workspace?.runs.find(item => item.status === 'failed');
    if (!run) return;
    const result = await api<{ run: { id: string } }>(`/api/runs/${run.id}/retry`, {});
    activeRun.current = result.run.id; setRunning(true); setError(''); setAnswer('');
    await refresh();
  }
  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    let fetching = false;
    let disconnected = false;
    const timer = setInterval(async () => {
      if (fetching) return;
      fetching = true;
      try {
        const snapshot = await api<WorkspaceSnapshot>('/api/workspace');
        if (cancelled) return;
        if (disconnected) { setError(''); disconnected = false; }
        setWorkspace(snapshot);
        const run = snapshot.runs.find(item => item.id === activeRun.current);
        if (run && ['succeeded', 'failed', 'waiting_input'].includes(run.status)) {
          if (run.status === 'failed') { setRunning(false); setError(run.error || 'The event team could not finish. You can retry.'); return; }
          const completed = snapshot.tasks.filter(task => task.runId === run.id && task.status === 'succeeded');
          const final = completed[0];
          const result = final?.result as { summary?: string; outcome?: { summary?: string } } | null;
          setAnswer(result?.summary ?? result?.outcome?.summary ?? 'Your event plan has been updated.');
          // A stage change continues the work in a new run: follow it, or the plan on screen goes stale.
          const next = run.status === 'succeeded' ? activeRunOf(snapshot) : undefined;
          if (next) activeRun.current = next.id; else setRunning(false);
        }
      } catch { if (!cancelled) { disconnected = true; setError('Reconnecting to your team… Your work continues in the background.'); } }
      finally { fetching = false; }
    }, 2500);
    return () => { cancelled = true; clearInterval(timer); };
  }, [running]);
  async function saveRecord(record: EventDraftRecord, fields: EventDraftFields) {
    await api(`/api/drafts/${record.id}`, { expectedVersion: record.version, fields }, 'PATCH');
    await refresh();
  }
  return { workspace, brand, brandLookupOff, error, running, answer, extractBrand, saveBrief, saveRecord, askTeam, runEventAction, retryRun, refresh, follow, clearAnswer: () => setAnswer(''), clearError: () => setError('') };
}
