import { NextResponse } from 'next/server';
import { listApprovalsForRequest } from '@/lib/server/executor/api';
import { getWorkspaceForRequest } from '@/lib/server/workspace/session';
import { courseModeEnabled } from '@/lib/server/course-mode';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  try { return NextResponse.json({ approvals: listApprovalsForRequest(workspaceId, new URL(request.url).searchParams.get('status')), courseMode: courseModeEnabled() }, { headers: { 'Cache-Control': 'no-store' } }); }
  catch { return NextResponse.json({ error: 'Approvals could not be loaded.' }, { status: 503 }); }
}
