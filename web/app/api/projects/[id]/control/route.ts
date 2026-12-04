import { NextResponse } from 'next/server';
import { controlProjectFromRequest } from '@/lib/server/pipeline/project-api';
import { ProjectStageError, WorkspaceNotFound } from '@/lib/server/workspace/repository';
import { getWorkspaceForRequest, readBoundedJson } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Stop the agents (pause), resume, start over, or move the project to a stage: { action, stage? }. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  try {
    const { id } = await context.params;
    return NextResponse.json(controlProjectFromRequest(workspaceId, id, await readBoundedJson(request, 2_000)));
  } catch (error) {
    if (error instanceof WorkspaceNotFound) return NextResponse.json({ error: error.message }, { status: 404 });
    if (error instanceof ProjectStageError || error instanceof TypeError) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ error: 'The project could not be changed.' }, { status: 503 });
  }
}
