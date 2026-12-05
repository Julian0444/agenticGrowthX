import { raiseDecisionFromRequest, withSession } from '@/lib/server/materials/api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  return withSession(request, (session, req) => raiseDecisionFromRequest(session, req, id), 201);
}
