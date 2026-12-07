'use client';
import { useCallback, useEffect, useState } from 'react';
import { workspaceHeaders } from '@/lib/client/workspace-request';
import type { ApprovalRequest, ExecuteOutcome, ExecutionRecord } from '@/lib/contracts/approval';

export type ApprovalItem = ApprovalRequest & { execution: ExecutionRecord | null };

async function request<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET', cache: 'no-store',
    headers: { ...workspaceHeaders(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Approvals could not be loaded.');
  return data as T;
}

let lastCourseMode = true;
const fetchApprovals = () => request<{ approvals: ApprovalItem[]; courseMode?: boolean }>('/api/approvals').then(data => { lastCourseMode = data.courseMode !== false; return data.approvals; });

/** What happened after a decision, in plain words. Never claims a send that did not happen. */
export function outcomeText(outcome: ExecuteOutcome | null, status: ApprovalRequest['status']): string {
  if (status === 'rejected') return 'Rejected. Nothing was sent.';
  if (!outcome) return status === 'approved' ? 'Approved. It will be sent at its scheduled time.' : `This request is ${status}.`;
  if (outcome.outcome === 'executed' && outcome.execution.result?.mode === 'copy_ready') return 'Approved. The copy is ready to post; the app does not post it for you.';
  if (outcome.outcome === 'executed') return outcome.execution.simulated ? 'Approved and run with the demo provider: nothing was delivered.' : 'Approved and sent.';
  if (outcome.outcome === 'already_executed') return 'This request already ran.';
  if (outcome.outcome === 'failed') return `Approved, but sending failed: ${outcome.execution.error ?? 'the provider refused it'}.`;
  if (outcome.reason === 'scheduled') return 'Approved. It will run at its scheduled time.';
  return `Approved, but not sent: ${outcome.detail}`;
}

/** The workspace's approval requests. Loads when enabled and refreshes while the team works or the inbox is open. */
export function useApprovals(enabled: boolean, ready: boolean, live: boolean) {
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [error, setError] = useState('');
  const [courseMode, setCourseMode] = useState(true);

  const refresh = useCallback(async () => {
    const list = await fetchApprovals();
    setApprovals(list);
    setCourseMode(lastCourseMode);
    return list;
  }, []);

  useEffect(() => {
    if (!enabled || !ready) return;
    let cancelled = false;
    const load = () => fetchApprovals().then(list => { if (!cancelled) { setApprovals(list); setCourseMode(lastCourseMode); setError(''); } })
      .catch(caught => { if (!cancelled) setError(caught instanceof Error ? caught.message : 'Approvals could not be loaded.'); });
    void load();
    const timer = setInterval(() => { void load(); }, live ? 3000 : 15000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [enabled, ready, live]);

  const decide = useCallback(async (id: string, decision: 'approved' | 'rejected', note?: string) => {
    const result = await request<{ approval: ApprovalRequest; execution: ExecuteOutcome | null }>(`/api/approvals/${encodeURIComponent(id)}/decision`, { decision, note });
    await refresh();
    return outcomeText(result.execution, result.approval.status === 'executed' || result.approval.status === 'failed' ? 'approved' : result.approval.status);
  }, [refresh]);

  const revise = useCallback(async (id: string, subject: string, body: string) => {
    const result = await request<{ approval: ApprovalRequest }>(`/api/approvals/${encodeURIComponent(id)}/revise`, { subject, body });
    await refresh();
    return result.approval;
  }, [refresh]);

  return { approvals, courseMode, pending: approvals.filter(item => item.status === 'pending'), error, refresh, decide, revise };
}
