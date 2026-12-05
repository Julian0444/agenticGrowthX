import { startRunFromRequest } from '@/lib/server/course/api';
import { withSession } from '@/lib/server/materials/api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Queue a Workflow analysis, or run an approved and enabled instruction. The worker picks it up. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  return withSession(request, (session, req) => startRunFromRequest(session, req, id), 201);
}
