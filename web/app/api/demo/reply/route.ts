import { NextResponse } from 'next/server';
import { courseModeEnabled } from '@/lib/server/course-mode';
import { isDemoReplyKind, simulateReplyToApproval } from '@/lib/server/outreach/demo-replies';
import { WorkspaceVersionConflict } from '@/lib/server/workspace/repository';
import { demoModeEnabled, getWorkspaceForRequest, readBoundedJson } from '@/lib/server/workspace/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Demo only: the organizer "answers" a simulated email. Course mode must be on. */
export async function POST(request: Request) {
  if (!demoModeEnabled() || !courseModeEnabled()) return NextResponse.json({ error: 'Simulated replies are only available in the course demo.' }, { status: 404 });
  const workspaceId = getWorkspaceForRequest(request);
  if (!workspaceId) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  try {
    const body = await readBoundedJson(request, 2_000) as { approvalId?: unknown; kind?: unknown };
    if (typeof body.approvalId !== 'string' || !isDemoReplyKind(body.kind)) return NextResponse.json({ error: 'Choose an approved email and a reply type.' }, { status: 400 });
    const result = simulateReplyToApproval(workspaceId, body.approvalId, body.kind);
    return NextResponse.json({ label: result.classification?.label ?? null, suppressed: result.suppressed, queued: Boolean(result.trigger?.task), duplicate: result.duplicate });
  } catch (error) {
    const status = error instanceof WorkspaceVersionConflict ? 409 : 400;
    return NextResponse.json({ error: error instanceof Error ? error.message : 'The reply could not be simulated.' }, { status });
  }
}
