import { NextResponse } from 'next/server';
import { readEventResults } from '@/lib/server/pipeline/event-results';
import { getWorkspaceForRequest } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** What the team produced for one event: contacts, drafted emails and posts, campaigns. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  const { id } = await context.params;
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) return NextResponse.json({ error: 'Invalid event.' }, { status: 400 });
  try {
    return NextResponse.json(readEventResults(workspaceId, id), { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'The results could not be loaded.' }, { status: 503 });
  }
}
