import { NextResponse } from 'next/server';
import { createGuestSession } from '@/lib/server/workspace/repository';
import { demoModeEnabled, getSessionForRequest, sessionCookie } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Keep a valid session; otherwise start a guest with a private workspace. */
export async function POST(request: Request) {
  if (!demoModeEnabled()) return NextResponse.json({ error: 'Demo sessions are disabled.' }, { status: 404 });
  const existing = getSessionForRequest(request);
  if (existing) return NextResponse.json({ expiresAt: existing.expiresAt, demoMode: true, loginMethod: existing.loginMethod });
  const session = createGuestSession();
  const response = NextResponse.json({ expiresAt: session.expiresAt, demoMode: true, loginMethod: session.loginMethod });
  const cookie = sessionCookie(session.token, session.expiresAt);
  response.cookies.set(cookie.name, cookie.value, cookie.options);
  return response;
}
