import { NextResponse } from 'next/server';
import { WorkspaceNotFound, WorkspaceVersionConflict, createRun } from '@/lib/server/workspace/repository';
import { getWorkspaceForRequest, readBoundedJson } from '@/lib/server/workspace/session';
import { isEventAction } from '@/lib/contracts/event-actions';
import { startEventAction } from '@/lib/server/pipeline/event-actions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  try {
    const body = await readBoundedJson(request, 8_000) as Record<string, unknown>;
    if (body.opportunityId !== undefined && (typeof body.opportunityId !== 'string' || body.opportunityId.length > 120)) {
      return NextResponse.json({ error: 'opportunityId is invalid.' }, { status: 400 });
    }
    if (body.idempotencyKey !== undefined && (typeof body.idempotencyKey !== 'string' || body.idempotencyKey.length > 200)) {
      return NextResponse.json({ error: 'idempotencyKey is invalid.' }, { status: 400 });
    }
    if (body.objective !== undefined && (typeof body.objective !== 'string' || body.objective.length > 1200)) return NextResponse.json({ error: 'The request is too long.' }, { status: 400 });
    if (body.projectId !== undefined && body.projectId !== null && (typeof body.projectId !== 'string' || body.projectId.length > 120)) {
      return NextResponse.json({ error: 'projectId is invalid.' }, { status: 400 });
    }
    // An action on one event: the server chooses the agent and its instructions.
    if (body.action !== undefined) {
      if (!isEventAction(body.action) || typeof body.opportunityId !== 'string') return NextResponse.json({ error: 'A known action and an opportunityId are required.' }, { status: 400 });
      const started = startEventAction(workspaceId, { action: body.action, opportunityId: body.opportunityId, projectId: (body.projectId as string | null | undefined) ?? null, idempotencyKey: body.idempotencyKey as string | undefined });
      return NextResponse.json(started, { status: 202 });
    }
    const result = createRun(workspaceId, {
      opportunityId: body.opportunityId as string | undefined,
      objective: body.objective as string | undefined,
      idempotencyKey: body.idempotencyKey as string | undefined,
      projectId: (body.projectId as string | null | undefined) ?? null,
    });
    return NextResponse.json(result, { status: 202 });
  } catch (error) {
    if (error instanceof WorkspaceVersionConflict) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof WorkspaceNotFound) return NextResponse.json({ error: error.message }, { status: 404 });
    const message = error instanceof Error ? error.message : 'Run could not be created.';
    return NextResponse.json({ error: message }, { status: message.includes('too large') ? 413 : 400 });
  }
}
