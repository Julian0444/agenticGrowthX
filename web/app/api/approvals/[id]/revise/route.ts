import { NextResponse } from 'next/server';
import { ApprovalStateError, reviseFromRequest } from '@/lib/server/executor/api';
import { WorkspaceNotFound } from '@/lib/server/workspace/repository';
import { getSessionForRequest, readBoundedJson } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A signed-in person edits a pending email; a new pending request with the edited content replaces it. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const session = getSessionForRequest(request);
  if (!session) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  if (request.headers.get('origin') && request.headers.get('origin') !== new URL(request.url).origin) return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 });
  try {
    const { id } = await context.params;
    const raw = await readBoundedJson(request, 30_000);
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    return NextResponse.json({ approval: reviseFromRequest(session.workspaceId, id, body, `${session.loginMethod}:${session.userId}`) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof WorkspaceNotFound) return NextResponse.json({ error: error.message }, { status: 404 });
    if (error instanceof ApprovalStateError) return NextResponse.json({ error: error.message }, { status: 409 });
    return NextResponse.json({ error: error instanceof Error ? error.message : 'The edit could not be saved.' }, { status: 400 });
  }
}
