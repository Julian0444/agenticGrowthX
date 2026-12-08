import { NextResponse } from 'next/server';
import { getEventDetail } from '@growthx/catalog';
import type { WorkspaceOpportunity } from '@/lib/contracts/agent-workspace';
import { readWorkspaceSnapshot } from '@/lib/server/workspace/repository';
import { getWorkspaceForRequest } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** What the read-only catalog records for a saved event (dates, place, sources), so the plan and the map can show it. */
function withCatalogEvent(opportunity: WorkspaceOpportunity): WorkspaceOpportunity {
  if (!opportunity.catalogEventId) return { ...opportunity, event: null };
  try { return { ...opportunity, event: getEventDetail(opportunity.catalogEventId) }; }
  catch { return { ...opportunity, event: null }; }
}

export async function GET(request: Request) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  try {
    const snapshot = readWorkspaceSnapshot(workspaceId);
    return NextResponse.json({ ...snapshot, opportunities: snapshot.opportunities.map(withCatalogEvent) });
  }
  catch { return NextResponse.json({ error: 'Workspace could not be loaded.' }, { status: 503 }); }
}
