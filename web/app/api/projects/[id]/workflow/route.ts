import { workflowState } from '@/lib/server/course/api';
import { withSession } from '@/lib/server/materials/api';
import { listMaterials } from '@/lib/server/materials/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Patterns, instructions, revision briefs and runs for the project's automation. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  return withSession(request, session => { listMaterials(session.workspaceId, id); return workflowState(session, id); });
}
