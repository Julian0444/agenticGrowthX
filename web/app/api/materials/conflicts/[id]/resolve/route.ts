import { resolveConflictFromRequest, withSession } from '@/lib/server/materials/api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Only a signed-in person resolves a conflict; the conflicting comments are kept unchanged. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  return withSession(request, (session, req) => resolveConflictFromRequest(session, req, id));
}
