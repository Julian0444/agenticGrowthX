import { approvePatternFromRequest } from '@/lib/server/course/api';
import { withSession } from '@/lib/server/materials/api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A person approves a pattern with enough evidence; it becomes an approved instruction. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  return withSession(request, (session, req) => approvePatternFromRequest(session, req, id), 201);
}
