import { withSession } from '@/lib/server/materials/api';
import { projectThreads } from '@/lib/server/outreach/inbox';
import { readProjectState } from '@/lib/server/workspace/repository';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The project's email threads: sent emails, organizer replies, their labels and stated terms. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  return withSession(request, session => { readProjectState(session.workspaceId, id); return { threads: projectThreads(session.workspaceId, id) }; });
}
