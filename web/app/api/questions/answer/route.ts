import { NextResponse } from 'next/server';
import { answerQuestion } from '@/lib/server/pipeline/questions';
import { ProjectStageError, WorkspaceNotFound } from '@/lib/server/workspace/repository';
import { getWorkspaceForRequest, readBoundedJson } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Answer a question an agent is waiting on: { taskId, answer }. */
export async function POST(request: Request) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  try {
    return NextResponse.json(answerQuestion(workspaceId, (await readBoundedJson(request, 4_000)) as { taskId: unknown; answer: unknown }), { status: 202 });
  } catch (error) {
    if (error instanceof WorkspaceNotFound) return NextResponse.json({ error: error.message }, { status: 404 });
    if (error instanceof ProjectStageError || error instanceof TypeError) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ error: 'The answer could not be sent.' }, { status: 503 });
  }
}
