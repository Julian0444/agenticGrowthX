import { NextResponse } from 'next/server';
import { deleteProjectFromRequest, readProjectDetail, updateProjectFromRequest } from '@/lib/server/pipeline/project-api';
import { ProjectStageError, WorkspaceNotFound } from '@/lib/server/workspace/repository';
import { getWorkspaceForRequest, readBoundedJson } from '@/lib/server/workspace/session';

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

function failure(error: unknown, fallback: string) {
  if (error instanceof WorkspaceNotFound) return NextResponse.json({ error: error.message }, { status: 404 });
  if (error instanceof ProjectStageError || error instanceof TypeError) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ error: fallback }, { status: 503 });
}

/** Edit the project's goal or budget. */
export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  try {
    const { id } = await context.params;
    return NextResponse.json({ project: updateProjectFromRequest(workspaceId, id, await readBoundedJson(request, 4_000)) });
  } catch (error) { return failure(error, 'The project could not be updated.'); }
}

/** Delete the project; its unfinished agent work is cancelled. */
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  try {
    const { id } = await context.params;
    return NextResponse.json(deleteProjectFromRequest(workspaceId, id));
  } catch (error) { return failure(error, 'The project could not be deleted.'); }
}
