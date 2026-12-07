import { NextResponse } from 'next/server';
import { connectedMailbox, disconnectMailbox, googleConfigFromEnv } from '@/lib/server/executor/providers/gmail';
import { getWorkspaceForRequest } from '@/lib/server/workspace/session';
import { courseModeEnabled } from '@/lib/server/course-mode';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Which mailbox approved emails are sent from. Tokens never leave the server. */
export async function GET(request: Request) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  return NextResponse.json({ mailbox: connectedMailbox(workspaceId), canConnect: !courseModeEnabled() && Boolean(googleConfigFromEnv()), courseMode: courseModeEnabled() }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function DELETE(request: Request) {
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  if (request.headers.get('origin') && request.headers.get('origin') !== new URL(request.url).origin) return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 });
  return NextResponse.json({ disconnected: disconnectMailbox(workspaceId) });
}
