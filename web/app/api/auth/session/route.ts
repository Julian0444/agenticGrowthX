import { NextResponse } from 'next/server';
import { getSessionForRequest } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Who is signed in. Demo logins are reported as unverified. */
export async function GET(request: Request) {
  const session = getSessionForRequest(request);
  if (!session) return NextResponse.json({ signedIn: false }, { status: 401 });
  return NextResponse.json({
    signedIn: true, loginMethod: session.loginMethod, email: session.email, verified: false, demoMode: true, expiresAt: session.expiresAt,
  }, { headers: { 'Cache-Control': 'no-store' } });
}
