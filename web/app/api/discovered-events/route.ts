import { NextResponse } from 'next/server';
import { discoveredEventViews } from '@/lib/server/workspace/repository';
import { getWorkspaceForRequest } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Events Web Scout found, with their sources and how well those sources agree. */
export async function GET(request: Request) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  try { return NextResponse.json({ events: discoveredEventViews(workspaceId) }, { headers: { 'Cache-Control': 'no-store' } }); }
  catch { return NextResponse.json({ error: 'Discovered events could not be loaded.' }, { status: 503 }); }
}
