import { NextResponse } from 'next/server';
import { readProjectDetail } from '@/lib/server/pipeline/project-api';
import { WorkspaceNotFound } from '@/lib/server/workspace/repository';
import { getWorkspaceForRequest } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  try {
    const { id } = await context.params;
    return NextResponse.json({ project: readProjectDetail(workspaceId, id) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof WorkspaceNotFound) return NextResponse.json({ error: error.message }, { status: 404 });
    return NextResponse.json({ error: 'The project could not be loaded.' }, { status: 503 });
  }
}
