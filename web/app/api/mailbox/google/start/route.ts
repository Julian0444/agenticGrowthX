import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { googleAuthorizationUrl, googleConfigFromEnv } from '@/lib/server/executor/providers/gmail';
import { signParts, tokenSecret } from '@/lib/server/outreach/tokens';
import { getSessionForRequest } from '@/lib/server/workspace/session';
import { COURSE_MODE_NOTICE, courseModeEnabled } from '@/lib/server/course-mode';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Start connecting the workspace's Gmail mailbox. The state is signed and expires in ten minutes. */
export async function GET(request: Request) {
  const session = getSessionForRequest(request);
  if (!session) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  if (courseModeEnabled()) return NextResponse.json({ error: COURSE_MODE_NOTICE }, { status: 403 });
  const config = googleConfigFromEnv();
  const secret = tokenSecret();
  if (!config || !secret) return NextResponse.json({ error: 'Gmail connection is not configured on this deployment.' }, { status: 503 });
  const state = signParts('oauth-google', [session.workspaceId, session.userId, String(Date.now() + 10 * 60_000), randomUUID()], secret);
  return NextResponse.redirect(googleAuthorizationUrl(config, state), 302);
}
