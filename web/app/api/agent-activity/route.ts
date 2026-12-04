import { NextResponse } from 'next/server';
import { readAgentActivity } from '@/lib/server/workspace/repository';
import { getWorkspaceForRequest } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** What each agent is doing now and just finished, for the activity bar. */
export async function GET(request: Request) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  try {
    return NextResponse.json(readAgentActivity(workspaceId), { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Activity could not be loaded.' }, { status: 503 });
  }
}
