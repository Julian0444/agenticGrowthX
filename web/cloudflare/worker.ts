import { DurableObject } from 'cloudflare:workers';
import { initialize, inWorkspace } from './storage';
import * as repository from '../lib/server/workspace/repository';
import { brainbaseClientForClaim, generateCoverAndPreview, runNextTask, type CoverGenerator } from '../lib/server/pipeline/task-host';
import { runDueSchedules } from '../lib/server/discovery/scheduler';
import { ApprovalStateError, decideFromRequest, listApprovalsForRequest, reviseFromRequest } from '../lib/server/executor/api';
import { createProjectFromRequest, listProjectSummaries, readProjectDetail, readProjectReport } from '../lib/server/pipeline/project-api';
import { extractCompanyBrand, groundEventDesign, refreshCompanyBrand } from '../lib/server/taste/client';
import { TASTE_OPPORTUNITIES } from '../lib/demo/taste-labs';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import type { EventDraftFields } from '../lib/contracts/agent-workspace';
import { validPreferences } from '../lib/contracts/event-brief';
import { getEventDetail } from './catalog';
import { loadPreparedDemo } from '../lib/server/prepared-demo';
import { generateEventCover, readEventCover } from './event-covers';
import { shareToken, readShare, publicPreview, escapeHtml } from './shared-preview';
import type { EventPagePreview } from '../lib/server/workspace/repository';

interface Env {
  AI: Ai;
  ASSETS: Fetcher;
  WORKSPACES: DurableObjectNamespace<EventWorkspace>;
  BRAINBASE_API_KEY?: string;
  TASTE_API_KEY: string;
  SESSION_SECRET: string;
}
const COOKIE = 'growthx_workspace';
async function sign(value: string, secret: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value)))].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
async function session(request: Request, secret: string): Promise<string | null> {
  const raw = request.headers.get('cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const [id, expiration, signature] = raw?.split('.') ?? [];
  if (!id || !/^[a-f0-9-]{36}$/.test(id) || !expiration || Number(expiration) < Date.now() || !signature) return null;
  const expected = await sign(`${id}.${expiration}`, secret);
  if (expected.length !== signature.length) return null;
  let different = 0;
  for (let i = 0; i < expected.length; i++) different |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return different ? null : id;
}
const SESSION_MS = 30 * 86_400_000;
async function sessionCookie(id: string, secret: string): Promise<string> {
  const value = `${id}.${Date.now() + SESSION_MS}`;
  return `${COOKIE}=${value}.${await sign(value, secret)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_MS / 1000}`;
}
/** A stable, secret-keyed workspace ID for an email, in the UUID shape sessions accept. */
async function emailWorkspaceId(email: string, secret: string): Promise<string> {
  const hex = (await sign(`demo-email:${email}`, secret)).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
async function json(request: Request, max = 45_000): Promise<Record<string, unknown>> {
  if (Number(request.headers.get('content-length')) > max) throw new TypeError('This request is too large.');
  const reader = request.body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = []; let size = 0;
  for (;;) { const result = await reader.read(); if (result.done) break; size += result.value.length; if (size > max) { await reader.cancel(); throw new TypeError('This request is too large.'); } chunks.push(result.value); }
  const raw = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { raw.set(chunk, offset); offset += chunk.length; }
  return JSON.parse(new TextDecoder().decode(raw));
}

export class EventWorkspace extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    initialize(ctx.storage);
    // Secrets belong to this deployment, never to browser bundles or model prompts.
    process.env.TASTE_API_KEY = env.TASTE_API_KEY ?? '';
  }
  private async preparedMode(): Promise<boolean> {
    return Boolean(await this.ctx.storage.get<boolean>('prepared-mode'));
  }
  private coverGenerator(demo: boolean): CoverGenerator {
    return {
      generate: async ({ fields, brand }) => {
        const generated = await generateEventCover(this.ctx.storage, this.env.AI, fields, brand);
        return { ...generated, url: `/api/${demo ? 'demo/' : ''}covers/${generated.id}`, provider: 'cloudflare-workers-ai' };
      },
    };
  }
  private async createCover(id: string, opportunityId: string) {
    const demo = await this.preparedMode();
    return generateCoverAndPreview(id, opportunityId, this.coverGenerator(demo), previewId => `${demo ? '/demo' : ''}/preview/${previewId}`);
  }
  async handle(request: Request): Promise<Response> {
    return inWorkspace(this.ctx.storage, async () => {
      try {
        const id = repository.ensureLocalWorkspace();
        const path = new URL(request.url).pathname;
        const method = request.method;
        const body = method === 'GET' ? {} : await json(request);
        if (/^\/api\/(?:demo\/)?covers\/[a-f0-9]+$/.test(path) && method === 'GET') {
          const bytes = readEventCover(this.ctx.storage, path.split('/').at(-1)!);
          return bytes ? new Response(bytes, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' } }) : new Response('Cover not found', { status: 404 });
        }
        if (path === '/api/event-cover' && method === 'POST') {
          if (typeof body.opportunityId !== 'string') throw new TypeError('Choose an event first.');
          return Response.json(await this.createCover(id, body.opportunityId));
        }
        if (path === '/api/workspace') {
          const snapshot = repository.readWorkspaceSnapshot(id);
          if (snapshot.tasks.some(task => ['queued', 'running'].includes(task.status))) await this.ctx.storage.setAlarm(Date.now() + 1000);
          return Response.json({ ...snapshot, modelConfigured: Boolean(this.env.BRAINBASE_API_KEY), provider: 'brainbase', opportunities: snapshot.opportunities.map(item => ({ ...item, event: item.catalogEventId ? getEventDetail(item.catalogEventId) : null })) });
        }
        if (path === '/api/demo/plan' && method === 'POST') {
          if (request.headers.get('X-GrowthX-Workspace') === 'prepared-demo') await this.ctx.storage.put('prepared-mode', true);
          const result = loadPreparedDemo(id, request.headers.get('X-GrowthX-Workspace') === 'prepared-demo' ? '/demo/preview' : '/preview');
          return Response.json({ ...result, workspace: { ...result.workspace, modelConfigured: Boolean(this.env.BRAINBASE_API_KEY), provider: 'brainbase', opportunities: result.workspace.opportunities.map(item => ({ ...item, event: item.catalogEventId ? getEventDetail(item.catalogEventId) : null })) } });
        }
        if (path === '/api/briefs' && method === 'POST') {
          const brief = body.brief as ResearchBrief;
          if (!brief || !validPreferences(brief.preferences) || !['company', 'website', 'objective', 'audience', 'topics', 'geography', 'from', 'to', 'budget', 'currency', 'constraints'].every(key => typeof (brief as unknown as Record<string, unknown>)[key] === 'string') || JSON.stringify(brief).length > 24_000) throw new TypeError('Complete the company brief.');
          return Response.json(repository.saveBrief(id, brief, Number(body.expectedVersion)), { status: 201 });
        }
        if (path === '/api/brand') {
          if (method === 'GET') return Response.json({ configured: Boolean(this.env.TASTE_API_KEY), brand: await refreshCompanyBrand(id) });
          if (typeof body.website !== 'string' || body.website.length > 500) throw new TypeError('Enter your company website.');
          return Response.json({ brand: await extractCompanyBrand(id, body.website) });
        }
        if (path === '/api/taste-plan' && method === 'POST') {
          const before = repository.readWorkspaceSnapshot(id);
          const mapping: Record<string, string> = {};
          for (const event of TASTE_OPPORTUNITIES) {
            const ref = `research:taste:${event.id}`;
            const opportunity = before.opportunities.find(item => item.evidenceIds.includes(ref)) ?? repository.createOpportunity(id, { title: event.title, action: event.kind, state: event.kind === 'host' ? 'proposal' : 'needs_review', rationale: event.recommendation, evidenceIds: [ref, ...event.sources.map(source => source.url)] });
            mapping[event.id] = opportunity.id;
            if (event.draft && !before.drafts.some(draft => draft.opportunityId === opportunity.id)) repository.createDraft(id, opportunity.id, { ...event.draft, format: event.format, agenda: event.agenda.map(item => `${item.time}: ${item.activity}`).join('\n'), host: 'Taste Labs · proposed', cta: 'Registration not open', date: '', timezone: '', location: '', productionBrief: event.recommendation, proposedDetails: { date: event.draft.date, time: event.draft.time, venue: event.draft.venue, capacity: event.draft.capacity }, sourceRefs: [ref, ...event.sources.map(source => source.url)] }, 'user');
          }
          return Response.json({ mapping, workspace: { ...repository.readWorkspaceSnapshot(id), modelConfigured: Boolean(this.env.BRAINBASE_API_KEY) } });
        }
        if (path === '/api/projects' && method === 'GET') return Response.json({ projects: listProjectSummaries(id) });
        const reportPath = path.match(/^\/api\/projects\/([A-Za-z0-9_-]{1,80})\/report$/);
        if (reportPath && method === 'GET') return Response.json(readProjectReport(id, reportPath[1]));
        if (path === '/api/discovered-events' && method === 'GET') return Response.json({ events: repository.discoveredEventViews(id) });
        if (path === '/api/approvals' && method === 'GET') return Response.json({ approvals: listApprovalsForRequest(id, new URL(request.url).searchParams.get('status')) });
        const decision = path.match(/^\/api\/approvals\/([A-Za-z0-9_-]{1,80})\/decision$/);
        if (decision && method === 'POST') {
          try { return Response.json(await decideFromRequest(id, decision[1], body, 'demo_session:cloudflare')); }
          catch (error) { if (error instanceof ApprovalStateError) return Response.json({ error: error.message }, { status: 409 }); throw error; }
        }
        const revise = path.match(/^\/api\/approvals\/([A-Za-z0-9_-]{1,80})\/revise$/);
        if (revise && method === 'POST') {
          try { return Response.json({ approval: reviseFromRequest(id, revise[1], body, 'demo_session:cloudflare') }); }
          catch (error) { if (error instanceof ApprovalStateError) return Response.json({ error: error.message }, { status: 409 }); throw error; }
        }
        if (path === '/api/projects' && method === 'POST') return Response.json({ project: createProjectFromRequest(id, body) }, { status: 201 });
        if (/^\/api\/projects\/[^/]+$/.test(path) && method === 'GET') return Response.json({ project: readProjectDetail(id, decodeURIComponent(path.split('/').at(-1)!)) });
        if (path === '/api/runs' && method === 'POST') {
          if (!this.env.BRAINBASE_API_KEY) return Response.json({ error: 'Connect Brainbase to start your event team.' }, { status: 503 });
          if (typeof body.objective !== 'string' || !body.objective.trim() || body.objective.length > 1200) throw new TypeError('Describe what you want your team to do.');
          const snapshot = repository.readWorkspaceSnapshot(id);
          if (snapshot.runs.some(run => ['running', 'queued'].includes(run.status))) return Response.json({ error: 'Your team is already working. Wait for this recommendation to finish.' }, { status: 409 });
          if (snapshot.runs.filter(run => Date.parse(run.createdAt) > Date.now() - 3_600_000).length >= 8) return Response.json({ error: 'This workspace has reached its hourly run limit.' }, { status: 429 });
          const result = repository.createRun(id, { objective: body.objective, opportunityId: typeof body.opportunityId === 'string' ? body.opportunityId : undefined, projectId: typeof body.projectId === 'string' ? body.projectId : null, idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : crypto.randomUUID() });
          await this.ctx.storage.setAlarm(Date.now() + 100);
          return Response.json(result, { status: 202 });
        }
        if (/^\/api\/runs\/[^/]+\/retry$/.test(path) && method === 'POST') {
          if (!this.env.BRAINBASE_API_KEY) return Response.json({ error: 'Connect Brainbase to continue.' }, { status: 503 });
          const run = repository.retryFailedRun(id, path.split('/')[3]);
          await this.ctx.storage.setAlarm(Date.now() + 100);
          return Response.json({ run }, { status: 202 });
        }
        if (path.startsWith('/api/drafts/') && method === 'PATCH') return Response.json(repository.updateDraft(id, path.split('/').at(-1)!, Number(body.expectedVersion), body.fields as EventDraftFields, 'user'));
        if (path === '/api/inbound/reply' && method === 'POST') {
          if (!this.env.BRAINBASE_API_KEY) return Response.json({ error: 'Connect Brainbase to process this reply.' }, { status: 503 });
          if (body.simulated !== true || typeof body.message !== 'string' || typeof body.opportunityId !== 'string' || typeof body.messageId !== 'string') throw new TypeError('The simulated reply is invalid.');
          if (body.projectId !== undefined && body.projectId !== null && typeof body.projectId !== 'string') throw new TypeError('The simulated reply is invalid.');
          const result = repository.recordInboundReply(id, { opportunityId: body.opportunityId, projectId: body.projectId ?? null, messageId: body.messageId, message: body.message, simulated: true });
          if (result.task) await this.ctx.storage.setAlarm(Date.now() + 100);
          return Response.json(result, { status: result.task ? 202 : 200 });
        }
        if (path.startsWith('/api/previews/') && method === 'GET') {
          const preview = repository.readEventPreview(id, path.split('/').at(-1)!);
          return preview ? Response.json(preview) : Response.json({ error: 'This draft belongs to another workspace or is unavailable.' }, { status: 404 });
        }
        if (path === '/api/event-design' && method === 'POST') {
          const brand = repository.readCompanyBrand(id);
          if (!brand || brand.status !== 'completed') return Response.json({ error: 'Your company identity is still being prepared by Taste.' }, { status: 409 });
          const draft = body.draft as Record<string, string>;
          if (!draft || !['title', 'description', 'audience'].every(key => typeof draft[key] === 'string' && draft[key].length <= 5000)) throw new TypeError('The event draft is incomplete.');
          const design = await groundEventDesign(id, `Shape the venue character, guest experience, invitation copy, cover imagery, lighting, sound, food and visual direction for an unpublished event page for ${brand.name}. Title: ${draft.title}. Description: ${draft.description}. Audience: ${draft.audience}. Use the extracted brand identity. Keep dates and venues as proposals. Preserve GrowthX's surrounding map and interface.`);
          const opportunityId = typeof body.opportunityId === 'string' ? body.opportunityId : null;
          const stored = opportunityId ? repository.readWorkspaceSnapshot(id).drafts.find(item => item.opportunityId === opportunityId) : null;
          if (opportunityId && !stored) throw new TypeError('Save the event draft first.');
          const fields: EventDraftFields = stored?.fields ?? { title: draft.title, description: draft.description, audience: draft.audience, format: 'Proposed event', agenda: '', host: brand.name, cta: 'Registration not open', date: draft.date ? `${draft.date} · proposed` : '', timezone: '', location: draft.venue ? `${draft.venue} · unconfirmed` : '', productionBrief: design.enhancedPrompt, sourceRefs: [brand.sourceUrl] };
          const preview = repository.provisionEventPreview(id, { opportunityId, fields, brand, design });
          const previewUrl = `${request.headers.get('X-GrowthX-Workspace') === 'prepared-demo' ? '/demo' : ''}/preview/${preview.id}`;
          if (opportunityId) { const run = repository.readWorkspaceSnapshot(id).runs[0]; if (run) repository.appendTimelineEvent(id, { runId: run.id, opportunityId, role: 'producer', kind: 'preview.provisioned', message: 'A Taste event landing is ready.', metadata: { url: previewUrl, visibility: 'private' } }); }
          return Response.json({ design, brand, previewUrl });
        }
        return Response.json({ error: 'This action is unavailable.' }, { status: 404 });
      } catch (error) {
        const status = error instanceof repository.WorkspaceVersionConflict ? 409 : error instanceof repository.WorkspaceNotFound ? 404 : 400;
        return Response.json({ error: error instanceof Error ? error.message : 'The request could not be completed.' }, { status });
      }
    });
  }
  async alarm() {
    await inWorkspace(this.ctx.storage, async () => {
      const apiKey = this.env.BRAINBASE_API_KEY;
      if (!apiKey) return;
      const demo = await this.preparedMode();
      const result = await runNextTask({
        workerId: `cloudflare-${this.ctx.id.toString().slice(0, 12)}`,
        leaseMs: 15 * 60_000,
        resumeOwned: true,
        modelClient: claim => brainbaseClientForClaim(claim, { apiKey, requestBudget: 20, infrastructure: 'cloudflare', resume: true }),
        coverGenerator: this.coverGenerator(demo),
        previewPath: previewId => `${demo ? '/demo' : ''}/preview/${previewId}`,
        // An alarm survives restarts and revisits a leased task if the instance exits.
        onClaimed: () => this.ctx.storage.setAlarm(Date.now() + 15 * 60_000),
      });
      if (result.outcome === 'idle') {
        const pending = repository.readWorkspaceSnapshot(repository.ensureLocalWorkspace()).tasks.some(task => task.status === 'running');
        if (pending) await this.ctx.storage.setAlarm(Date.now() + 60_000);
        else await this.runSchedules();
        return;
      }
      if (result.outcome === 'yielded') { await this.ctx.storage.setAlarm(Date.now() + 1000); return; }
      const snapshot = repository.readWorkspaceSnapshot(result.claim.workspaceId);
      if (snapshot.tasks.some(task => task.status === 'queued')) await this.ctx.storage.setAlarm(Date.now() + 1000);
      else if (snapshot.tasks.some(task => task.status === 'running')) await this.ctx.storage.setAlarm(Date.now() + 60_000);
      else await this.runSchedules();
    });
  }
  /**
   * The workspace's own scheduler: one Durable Object per workspace, so its
   * alarm (not a global cron) runs due discovery sweeps and freshness checks,
   * then sleeps until the next one is due.
   */
  private async runSchedules() {
    const id = repository.ensureLocalWorkspace();
    const result = await runDueSchedules(id);
    if (result.sweeps.some(item => item.task?.status === 'queued')) { await this.ctx.storage.setAlarm(Date.now() + 1000); return; }
    if (result.nextDueAt) await this.ctx.storage.setAlarm(Math.max(Date.now() + 60_000, Date.parse(result.nextDueAt)));
    else await this.ctx.storage.deleteAlarm();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const shared = url.pathname.match(/^\/(?:api\/shared|share)\/([A-Za-z0-9_.-]+)(\/cover)?$/);
    if (shared && request.method === 'GET') {
      const payload = await readShare(shared[1], env.SESSION_SECRET);
      if (!payload) return new Response('This share link has expired or is unavailable.', { status: 404 });
      const workspace = env.WORKSPACES.getByName(payload.workspace);
      const response = await workspace.handle(new Request(`${url.origin}/api/previews/${payload.preview}`));
      if (!response.ok) return new Response('Event unavailable', { status: 404 });
      const preview = await response.json() as EventPagePreview;
      if (shared[2]) {
        const cover = preview.fields.coverImageUrl;
        if (!cover) return new Response('Cover unavailable', { status: 404 });
        if (/^\/api\/(?:demo\/)?covers\/[a-f0-9]+$/.test(cover)) return workspace.handle(new Request(`${url.origin}${cover}`));
        if (cover.startsWith('/event-covers/')) return env.ASSETS.fetch(new Request(`${url.origin}${cover}`));
        return Response.redirect(cover, 302);
      }
      if (url.pathname.startsWith('/api/')) return Response.json(publicPreview(preview, shared[1]), { headers: { 'Cache-Control': 'no-store' } });
      const shell = await env.ASSETS.fetch(new Request(`${url.origin}/`));
      const metadata = `<meta property="og:title" content="${escapeHtml(preview.fields.title)}"><meta property="og:description" content="${escapeHtml(preview.fields.description.slice(0, 200))}"><meta property="og:image" content="${url.origin}/api/shared/${shared[1]}/cover"><meta name="twitter:card" content="summary_large_image"><meta name="robots" content="noindex">`;
      return new Response((await shell.text()).replace('</head>', `${metadata}</head>`), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (request.method !== 'GET' && request.headers.get('origin') && request.headers.get('origin') !== url.origin) return Response.json({ error: 'Origin not allowed.' }, { status: 403 });
    if (url.pathname === '/api/health') return Response.json({ status: 'ok', hosting: 'cloudflare-workers', agents: env.BRAINBASE_API_KEY ? 'brainbase' : 'configuration-required', taste: Boolean(env.TASTE_API_KEY), storage: 'durable-object-sqlite' });
    if (!env.SESSION_SECRET) return Response.json({ error: 'The workspace is being configured.' }, { status: 503 });
    const existing = await session(request, env.SESSION_SECRET);
    if (url.pathname === '/api/demo/session' && request.method === 'POST') {
      const id = existing ?? crypto.randomUUID();
      return Response.json({ demoMode: true, loginMethod: 'guest', expiresAt: new Date(Date.now() + SESSION_MS).toISOString() }, { headers: { 'Set-Cookie': await sessionCookie(id, env.SESSION_SECRET), 'Cache-Control': 'no-store' } });
    }
    if (url.pathname === '/api/auth/demo-login' && request.method === 'POST') {
      // Demo login: the email is NOT verified. It maps to a stable workspace so
      // the same address reaches the same Durable Object from any device.
      let email: string;
      try { email = repository.normalizeDemoEmail((await json(request, 2_000)).email); }
      catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'Enter a valid email address.' }, { status: 400 }); }
      const id = await emailWorkspaceId(email, env.SESSION_SECRET);
      return Response.json({ demoMode: true, loginMethod: 'demo_email', verified: false, expiresAt: new Date(Date.now() + SESSION_MS).toISOString() }, { headers: { 'Set-Cookie': await sessionCookie(id, env.SESSION_SECRET), 'Cache-Control': 'no-store' } });
    }
    if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
      return Response.json({ signedOut: true }, { headers: { 'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`, 'Cache-Control': 'no-store' } });
    }
    if (!existing) return Response.json({ error: 'Open your workspace to continue.' }, { status: 401 });
    if (url.pathname === '/api/auth/session' && request.method === 'GET') return Response.json({ signedIn: true, verified: false, demoMode: true }, { headers: { 'Cache-Control': 'no-store' } });
    const namespace = request.headers.get('X-GrowthX-Workspace') === 'prepared-demo' || url.pathname.startsWith('/api/demo/covers/') ? `${existing}:prepared` : existing;
    const sharing = url.pathname.match(/^\/api\/previews\/([a-f0-9]{24})\/share$/);
    if (sharing && request.method === 'POST') {
      const preview = await env.WORKSPACES.getByName(namespace).handle(new Request(`${url.origin}/api/previews/${sharing[1]}`));
      if (!preview.ok) return Response.json({ error: 'Open a saved landing first.' }, { status: 404 });
      const expires = Date.now() + 7 * 86_400_000;
      const token = await shareToken({ workspace: namespace, preview: sharing[1], expires }, env.SESSION_SECRET);
      return Response.json({ url: `${url.origin}/share/${token}`, expiresAt: new Date(expires).toISOString() }, { headers: { 'Cache-Control': 'no-store' } });
    }
    const response = await env.WORKSPACES.getByName(namespace).handle(request);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  },
} satisfies ExportedHandler<Env>;
