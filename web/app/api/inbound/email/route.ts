import { NextResponse } from 'next/server';
import { handleInboundEmail, verifyWebhookSignature } from '@/lib/server/outreach/inbound-webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY = 256_000;

/** Signed inbound email events (replies, bounces, complaints) from the email provider. */
export async function POST(request: Request) {
  const secret = process.env.INBOUND_WEBHOOK_SECRET?.trim();
  if (!secret) return NextResponse.json({ error: 'Inbound email is not configured.' }, { status: 503 });
  if (Number(request.headers.get('content-length')) > MAX_BODY) return NextResponse.json({ error: 'Too large.' }, { status: 413 });
  const raw = await request.text();
  if (raw.length > MAX_BODY) return NextResponse.json({ error: 'Too large.' }, { status: 413 });
  const headers = {
    id: request.headers.get('svix-id') ?? request.headers.get('webhook-id'),
    timestamp: request.headers.get('svix-timestamp') ?? request.headers.get('webhook-timestamp'),
    signature: request.headers.get('svix-signature') ?? request.headers.get('webhook-signature'),
  };
  if (!verifyWebhookSignature(raw, headers, secret)) return NextResponse.json({ error: 'Invalid signature.' }, { status: 401 });
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch { return NextResponse.json({ error: 'Expected JSON.' }, { status: 400 }); }
  try {
    const result = handleInboundEmail(payload, { webhookId: headers.id! });
    // Only the outcome is returned; message content stays in the workspace.
    return NextResponse.json({
      outcome: result.outcome,
      ...(result.outcome === 'ignored' ? { reason: result.reason } : {}),
      ...(result.outcome === 'recorded' ? { duplicate: result.result.duplicate } : {}),
    });
  } catch {
    return NextResponse.json({ error: 'The event could not be recorded.' }, { status: 500 });
  }
}
