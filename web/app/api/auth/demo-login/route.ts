import { NextResponse } from 'next/server';
import { signInWithDemoEmail } from '@/lib/server/workspace/repository';
import { demoModeEnabled, readBoundedJson, sessionCookie, sessionTokenFromCookieHeader } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Demo login: sign in with an email address that is NOT verified. Anyone who
 * enters the address reaches its workspace, so this exists only while demo
 * mode is enabled and until email magic links are configured.
 */
export async function POST(request: Request) {
  if (!demoModeEnabled()) return NextResponse.json({ error: 'Demo login is disabled.' }, { status: 404 });
  if (request.headers.get('origin') && request.headers.get('origin') !== new URL(request.url).origin) return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 });
  try {
    const body = await readBoundedJson(request, 2_000) as Record<string, unknown>;
    const session = signInWithDemoEmail(body.email, sessionTokenFromCookieHeader(request.headers.get('cookie')) ?? undefined);
    const response = NextResponse.json({ expiresAt: session.expiresAt, demoMode: true, loginMethod: session.loginMethod, verified: false });
    const cookie = sessionCookie(session.token, session.expiresAt);
    response.cookies.set(cookie.name, cookie.value, cookie.options);
    return response;
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Sign-in failed.' }, { status: 400 });
  }
}
