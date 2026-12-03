import { PreferenceReviewError, reviewPreference } from '@/lib/server/analytics/reports';
import { personOf, withSession } from '@/lib/server/materials/api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A person approves or rejects a preference the Analyst proposed. */
export async function POST(request: Request, context: { params: Promise<{ id: string; action: string }> }) {
  const { id, action } = await context.params;
  return withSession(request, session => {
    if (action !== 'approve' && action !== 'reject') throw new PreferenceReviewError('Use approve or reject.');
    return { preference: reviewPreference(session.workspaceId, id, action === 'approve' ? 'approved' : 'rejected', personOf(session)) };
  });
}
