import { addSourceFromRequest, withSession } from '@/lib/server/materials/api';
import { listMaterials } from '@/lib/server/materials/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** The project's sources, feedback comments, conflicts and open decisions. */
export async function GET(request: Request, context: Context) {
  const { id } = await context.params;
  return withSession(request, session => ({ materials: listMaterials(session.workspaceId, id) }));
}

/** Paste text (JSON) or upload a .txt, .md or .csv file (multipart). */
export async function POST(request: Request, context: Context) {
  const { id } = await context.params;
  return withSession(request, (session, req) => addSourceFromRequest(session, req, id), 201);
}
