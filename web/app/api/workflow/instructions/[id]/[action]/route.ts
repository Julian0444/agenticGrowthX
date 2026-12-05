import { instructionActionFromRequest } from '@/lib/server/course/api';
import { withSession } from '@/lib/server/materials/api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** approve, edit, disable, restore, revoke, enable or withdraw an instruction version, as a person. */
export async function POST(request: Request, context: { params: Promise<{ id: string; action: string }> }) {
  const { id, action } = await context.params;
  return withSession(request, (session, req) => instructionActionFromRequest(session, req, id, action));
}
