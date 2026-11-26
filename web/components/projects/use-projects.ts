'use client';
import { useCallback, useEffect, useState } from 'react';
import { workspaceHeaders } from '@/lib/client/workspace-request';
import type { CreateProjectRequest, ProjectSummary } from '@/lib/contracts/project';

const ACTIVE_KEY = 'growthx:active-project:v1';

async function request<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET', cache: 'no-store',
    headers: { ...workspaceHeaders(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Projects could not be loaded.');
  return data as T;
}

const fetchProjects = () => request<{ projects: ProjectSummary[] }>('/api/projects').then(data => data.projects);

/** The workspace's projects and which one the plan view is focused on. Refreshes while the team works. */
export function useProjects(enabled: boolean, ready: boolean, working: boolean) {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activeId, setActiveIdState] = useState<string | null>(null);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    const list = await fetchProjects();
    setProjects(list);
    return list;
  }, []);

  const setActiveId = useCallback((id: string | null) => {
    setActiveIdState(id);
    try { if (id) localStorage.setItem(ACTIVE_KEY, id); else localStorage.removeItem(ACTIVE_KEY); } catch { /* The focus still works for this visit. */ }
  }, []);

  // Load once the session exists and restore the focused project. While the team works,
  // stage progress changes, so keep refreshing; refresh once more when it stops.
  useEffect(() => {
    if (!enabled || !ready) return;
    let cancelled = false;
    let restored = false;
    const load = () => fetchProjects().then(list => {
      if (cancelled) return;
      setProjects(list);
      if (restored) return;
      restored = true;
      let saved: string | null = null;
      try { saved = localStorage.getItem(ACTIVE_KEY); } catch { /* Browser storage unavailable. */ }
      if (saved && list.some(item => item.project.id === saved)) setActiveIdState(saved);
    }).catch(caught => { if (!cancelled) setError(caught instanceof Error ? caught.message : 'Projects could not be loaded.'); });
    void load();
    const timer = working ? setInterval(() => { void load(); }, 2500) : undefined;
    return () => { cancelled = true; if (timer) clearInterval(timer); };
  }, [enabled, ready, working]);

  const create = useCallback(async (input: CreateProjectRequest) => {
    setError('');
    const data = await request<{ project: ProjectSummary }>('/api/projects', input);
    await refresh();
    setActiveId(data.project.project.id);
    return data.project;
  }, [refresh, setActiveId]);

  return { projects, active: projects.find(item => item.project.id === activeId) ?? null, activeId, setActiveId, create, refresh, error, clearError: () => setError('') };
}
