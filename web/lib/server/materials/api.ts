import { NextResponse } from 'next/server';
import { MAX_SOURCE_BYTES, type SourceKind } from '../../contracts/materials';
import { WorkspaceNotFound, type ResolvedSession } from '../workspace/repository';
import { getSessionForRequest, readBoundedJson } from '../workspace/session';
import { CourseRunError } from '../course/orchestrator';
import { InstructionError } from '../course/instructions';
import { resetMaterials, ResetError } from '../course/reset';
import { PreferenceReviewError } from '../analytics/reports';
import { CsvFormatError } from './csv';
import { addComment, addSource, decide, decodeUpload, MaterialsError, raiseConflict, raiseDecision, resolveConflict } from './store';

// Request handling for the materials routes. Every write needs a signed-in
// session from the same origin; the person is recorded as the author.

type Handler = (session: ResolvedSession, request: Request) => Promise<unknown> | unknown;

export async function withSession(request: Request, handler: Handler, status = 200): Promise<NextResponse> {
  const session = getSessionForRequest(request);
  if (!session) return NextResponse.json({ error: 'A demo session is required.' }, { status: 401 });
  if (request.method !== 'GET' && request.headers.get('origin') && request.headers.get('origin') !== new URL(request.url).origin) {
    return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 });
  }
  try {
    return NextResponse.json(await handler(session, request), { status, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof WorkspaceNotFound) return NextResponse.json({ error: error.message }, { status: 404 });
    if (error instanceof MaterialsError || error instanceof ResetError || error instanceof CsvFormatError || error instanceof InstructionError || error instanceof CourseRunError || error instanceof PreferenceReviewError || error instanceof TypeError) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ error: 'The request could not be completed.' }, { status: 503 });
  }
}

export const personOf = (session: ResolvedSession) => `${session.loginMethod}:${session.userId}`;
const field = (body: Record<string, unknown>, key: string) => (typeof body[key] === 'string' ? body[key] as string : '');

async function jsonBody(request: Request, maxBytes = 20_000): Promise<Record<string, unknown>> {
  const body = await readBoundedJson(request, maxBytes);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('A JSON object is required.');
  return body as Record<string, unknown>;
}

/** Paste (JSON) or upload (multipart form with a `file`). Uploaded bytes must be strict UTF-8. */
export async function addSourceFromRequest(session: ResolvedSession, request: Request, projectId: string) {
  const contentType = request.headers.get('content-type') ?? '';
  if (contentType.startsWith('multipart/form-data')) {
    if (Number(request.headers.get('content-length') ?? 0) > MAX_SOURCE_BYTES + 64_000) throw new MaterialsError(`The file is larger than the ${MAX_SOURCE_BYTES / 1_048_576} MiB limit.`);
    const form = await request.formData();
    const file = form.get('file');
    if (!file || typeof file === 'string') throw new MaterialsError('Choose a file to upload.');
    const content = decodeUpload(new Uint8Array(await file.arrayBuffer()));
    return addSource(session.workspaceId, {
      projectId, kind: String(form.get('kind') ?? 'past_material') as SourceKind, title: String(form.get('title') || file.name), filename: file.name,
      campaignLabel: String(form.get('campaignLabel') ?? '') || null, content, addedBy: personOf(session),
    });
  }
  const body = await jsonBody(request, MAX_SOURCE_BYTES * 2);
  return addSource(session.workspaceId, {
    projectId, kind: field(body, 'kind') as SourceKind, title: field(body, 'title'), content: field(body, 'content'),
    campaignLabel: field(body, 'campaignLabel') || null, filename: null, addedBy: personOf(session),
  });
}

export async function addCommentFromRequest(session: ResolvedSession, request: Request, projectId: string) {
  const body = await jsonBody(request);
  return {
    comment: addComment(session.workspaceId, {
      projectId, sourceRecordId: field(body, 'sourceRecordId'), body: field(body, 'body'), reviewRound: field(body, 'reviewRound'),
      draftLabel: field(body, 'draftLabel'), campaignLabel: field(body, 'campaignLabel') || null, author: field(body, 'author') || personOf(session), authorKind: 'human',
    }),
  };
}

export async function raiseConflictFromRequest(session: ResolvedSession, request: Request, projectId: string) {
  const body = await jsonBody(request);
  return { conflict: raiseConflict(session.workspaceId, { projectId, commentIds: body.commentIds, summary: field(body, 'summary'), raisedBy: personOf(session) }) };
}

export async function raiseDecisionFromRequest(session: ResolvedSession, request: Request, projectId: string) {
  const body = await jsonBody(request);
  return {
    decision: raiseDecision(session.workspaceId, {
      projectId, question: field(body, 'question'), commentIds: body.commentIds, conflictId: field(body, 'conflictId') || null, raisedBy: personOf(session),
    }),
  };
}

export async function resolveConflictFromRequest(session: ResolvedSession, request: Request, conflictId: string) {
  const body = await jsonBody(request);
  return { conflict: resolveConflict(session.workspaceId, conflictId, { resolution: field(body, 'resolution'), resolvedBy: personOf(session) }) };
}

export async function decideFromRequest(session: ResolvedSession, request: Request, decisionId: string) {
  const body = await jsonBody(request);
  return { decision: decide(session.workspaceId, decisionId, { decision: field(body, 'decision'), decidedBy: personOf(session) }) };
}

/** A person starts the feedback → revision brief flow over; everything is archived, not deleted. */
export function resetFromRequest(session: ResolvedSession, projectId: string) {
  return resetMaterials(session.workspaceId, projectId, personOf(session));
}
