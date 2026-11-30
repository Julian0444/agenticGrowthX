'use client';
import { useEffect, useState } from 'react';
import { workspaceHeaders } from '@/lib/client/workspace-request';
import type { AgentActivity } from '@/lib/contracts/agent-activity';

/** The team's live activity: polled every 3 seconds while anything is queued or running, every 8 when idle. */
export function useAgentActivity(enabled: boolean): AgentActivity {
  const [activity, setActivity] = useState<AgentActivity>({ active: [], recent: [], questions: [] });
  const busy = activity.active.length > 0;
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const load = () => fetch('/api/agent-activity', { cache: 'no-store', headers: workspaceHeaders() })
      .then(response => response.ok ? response.json() as Promise<AgentActivity> : null)
      .then(body => { if (!cancelled && body) setActivity(body); })
      .catch(() => undefined);
    void load();
    const timer = setInterval(load, busy ? 3000 : 8000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [enabled, busy]);
  return activity;
}
