import { NextResponse } from 'next/server';
import { endSession } from '@/lib/server/workspace/repository';
import { DEMO_SESSION_COOKIE, sessionTokenFromCookieHeader } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const token = sessionTokenFromCookieHeader(request.headers.get('cookie'));
  if (token) endSession(token);
  const response = NextResponse.json({ signedOut: true });
  response.cookies.delete(DEMO_SESSION_COOKIE);
  return response;
}
