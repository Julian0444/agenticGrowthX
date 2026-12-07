import { NextResponse } from 'next/server';
import { connectGmail, googleConfigFromEnv } from '@/lib/server/executor/providers/gmail';
import { tokenSecret, verifyParts } from '@/lib/server/outreach/tokens';
import { getSessionForRequest } from '@/lib/server/workspace/session';
import { courseModeEnabled } from '@/lib/server/course-mode';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Google redirects here. The signed state must match the signed-in session's workspace and still be fresh. */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const back = (status: string) => NextResponse.redirect(new URL(`/?mailbox=${status}`, url.origin), 302);
  if (courseModeEnabled()) return back('unavailable');
  const session = getSessionForRequest(request);
  const config = googleConfigFromEnv();
  const secret = tokenSecret();
  if (!session || !config || !secret) return back('unavailable');
  const state = verifyParts('oauth-google', url.searchParams.get('state'), secret);
  if (!state || state[0] !== session.workspaceId || state[1] !== session.userId || Number(state[2]) < Date.now()) return back('expired');
  const code = url.searchParams.get('code');
  if (!code || url.searchParams.get('error')) return back('declined');
  try {
    await connectGmail(session.workspaceId, { code, config, secret, connectedBy: `${session.loginMethod}:${session.userId}` });
    return back('connected');
  } catch {
    return back('failed');
  }
}
