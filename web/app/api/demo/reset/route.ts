import { NextResponse } from 'next/server';
import { endSession, stopWorkspaceWork } from '@/lib/server/workspace/repository';
import { DEMO_SESSION_COOKIE, demoModeEnabled, getSessionForRequest, sessionTokenFromCookieHeader } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Demo only: stop this browser's workspace and forget it, so the next page load
 * starts a new, empty one. Nothing is deleted from the database.
 */
export async function POST(request: Request) {
  if (!demoModeEnabled()) return NextResponse.json({ error: 'Demo reset is disabled.' }, { status: 404 });
  const session = getSessionForRequest(request);
  const stopped = session ? stopWorkspaceWork(session.workspaceId) : { pausedProjects: 0, cancelledTasks: 0 };
  const token = sessionTokenFromCookieHeader(request.headers.get('cookie'));
  if (token) endSession(token);
  const response = NextResponse.json({ reset: true, ...stopped });
  response.cookies.delete(DEMO_SESSION_COOKIE);
  return response;
}
