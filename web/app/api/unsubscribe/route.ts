import { transaction } from '@growthx/storage';
import { suppressAndWithdraw } from '@/lib/server/outreach/inbox';
import { readUnsubscribeToken, tokenSecret } from '@/lib/server/outreach/tokens';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (value: string) => value.replace(/[&<>"']/g, character => ENTITIES[character]);

function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escape(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:480px;margin:12vh auto;padding:0 16px;color:#202128;background:#fff}button{font:inherit;padding:10px 16px;border-radius:8px;border:1px solid #202128;background:#202128;color:#fff;cursor:pointer}p{line-height:1.5;color:#4b4f5c}</style></head>
<body><h1>${escape(title)}</h1>${body}</body></html>`;
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}

function target(request: Request) {
  return readUnsubscribeToken(new URL(request.url).searchParams.get('t'), tokenSecret());
}

/** A confirmation page. Opening the link changes nothing, so mail scanners that prefetch links cannot unsubscribe anyone. */
export async function GET(request: Request) {
  const found = target(request);
  if (!found) return page('This link is not valid', '<p>The unsubscribe link is incomplete or was not issued by us. Reply “unsubscribe” to the email instead.</p>', 400);
  const action = `?t=${encodeURIComponent(new URL(request.url).searchParams.get('t')!)}`;
  return page('Stop these emails?', `<p>We will not email <strong>${escape(found.address)}</strong> again about this outreach.</p><form method="post" action="${escape(action)}"><button type="submit">Unsubscribe</button></form>`);
}

/** The form button and RFC 8058 one-click unsubscribe both land here. */
export async function POST(request: Request) {
  const found = target(request);
  if (!found) return page('This link is not valid', '<p>The unsubscribe link is incomplete or was not issued by us.</p>', 400);
  try { transaction(() => suppressAndWithdraw(found.workspaceId, { address: found.address, reason: 'unsubscribe', source: 'link' })); }
  catch { return page('Something went wrong', '<p>Please reply “unsubscribe” to the email and we will remove you.</p>', 500); }
  return page('You are unsubscribed', `<p>We will not email <strong>${escape(found.address)}</strong> again about this outreach.</p>`);
}
