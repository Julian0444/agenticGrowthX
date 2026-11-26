import { NextResponse } from 'next/server';
import { createProjectFromRequest, listProjectSummaries } from '@/lib/server/pipeline/project-api';
import { WorkspaceNotFound } from '@/lib/server/workspace/repository';
import { getWorkspaceForRequest, readBoundedJson } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  try { return NextResponse.json({ projects: listProjectSummaries(workspaceId) }, { headers: { 'Cache-Control': 'no-store' } }); }
  catch { return NextResponse.json({ error: 'Projects could not be loaded.' }, { status: 503 }); }
}

export async function POST(request: Request) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  if (request.headers.get('origin') && request.headers.get('origin') !== new URL(request.url).origin) return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 });
  try {
    const body = await readBoundedJson(request, 4_000);
    return NextResponse.json({ project: createProjectFromRequest(workspaceId, body) }, { status: 201 });
  } catch (error) {
    if (error instanceof WorkspaceNotFound) return NextResponse.json({ error: error.message }, { status: 404 });
    return NextResponse.json({ error: error instanceof Error ? error.message : 'The project could not be created.' }, { status: 400 });
  }
}
