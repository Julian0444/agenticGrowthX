import { resetFromRequest, withSession } from '@/lib/server/materials/api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Start the feedback → revision brief flow over. Nothing is deleted: it is archived with who reset it and when. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  return withSession(request, session => resetFromRequest(session, id));
}
