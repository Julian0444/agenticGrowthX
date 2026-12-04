import { createHash, randomUUID } from 'node:crypto';
import { database as db, transaction as withTransaction } from '@growthx/storage';
import {
  ACCEPTED_EXTENSIONS, MAX_SOURCE_BYTES,
  type ConflictRecord, type FeedbackComment, type OpenDecision, type ProjectMaterials, type SourceFormat, type SourceKind, type SourceRecord,
} from '../../contracts/materials';
import { WorkspaceNotFound } from '../workspace/repository';
import { csvRecords } from './csv';

// Past campaign materials and the feedback inside them. People add sources and
// comments; people or agents may raise a conflict or an open decision; only a
// person (a signed-in session, through the routes) resolves or decides one.
// Nothing here merges, rewrites or deletes a comment.

export class MaterialsError extends Error {
  readonly code = 'MATERIALS';
}

type Row = Record<string, unknown>;
const text = (record: Row, key: string) => record[key] == null ? null : String(record[key]);
const now = () => new Date().toISOString();
const KINDS: SourceKind[] = ['past_material', 'organizer_reply', 'invitation_draft', 'note'];

function requireProject(workspaceId: string, projectId: string): void {
  if (!db().prepare('SELECT 1 FROM workspaces WHERE id = ?').get(workspaceId)) throw new WorkspaceNotFound('Workspace was not found.');
  if (!db().prepare('SELECT 1 FROM projects WHERE id = ? AND workspace_id = ?').get(projectId, workspaceId)) throw new MaterialsError('That project is not in this workspace.');
}

const clean = (value: unknown, max: number, field: string, required = true): string | null => {
  const result = typeof value === 'string' ? value.trim() : '';
  if (!result) { if (required) throw new MaterialsError(`${field} is required.`); return null; }
  if (result.length > max) throw new MaterialsError(`${field} must be at most ${max} characters.`);
  return result;
};

/** The format a filename implies, or an error that lists the accepted extensions. Pasted text (no filename) is plain text. */
export function formatForFilename(filename: string | null): SourceFormat {
  if (!filename) return 'text';
  const lower = filename.toLowerCase();
  if (lower.endsWith('.txt')) return 'text';
  if (lower.endsWith('.md')) return 'markdown';
  if (lower.endsWith('.csv')) return 'csv';
  throw new MaterialsError(`Only ${ACCEPTED_EXTENSIONS.join(', ')} files are accepted.`);
}

/** Decode uploaded bytes as strict UTF-8, or explain why they are rejected. */
export function decodeUpload(bytes: Uint8Array): string {
  if (bytes.byteLength > MAX_SOURCE_BYTES) throw new MaterialsError(`The file is larger than the ${MAX_SOURCE_BYTES / 1_048_576} MiB limit.`);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new MaterialsError('The file is not valid UTF-8 text.'); }
}

function mapSource(row: Row): SourceRecord {
  return {
    id: String(row.id), projectId: String(row.project_id), kind: row.kind as SourceKind, title: String(row.title), filename: text(row, 'filename'),
    format: row.format as SourceFormat, content: String(row.content), contentSha256: String(row.content_sha256), campaignLabel: text(row, 'campaign_label'),
    addedBy: String(row.added_by), createdAt: String(row.created_at),
  };
}

function mapComment(row: Row): FeedbackComment {
  return {
    id: String(row.id), projectId: String(row.project_id), sourceRecordId: String(row.source_record_id), campaignLabel: text(row, 'campaign_label'),
    reviewRound: String(row.review_round), draftLabel: String(row.draft_label), author: String(row.author), authorKind: row.author_kind as 'human' | 'agent',
    body: String(row.body), createdAt: String(row.created_at),
  };
}

const linked = (table: 'conflict_comments' | 'decision_comments', key: 'conflict_id' | 'decision_id', id: string) =>
  (db().prepare(`SELECT comment_id FROM ${table} WHERE ${key} = ? ORDER BY comment_id`).all(id) as Row[]).map(row => String(row.comment_id));

function mapConflict(row: Row): ConflictRecord {
  return {
    id: String(row.id), projectId: String(row.project_id), summary: String(row.summary), commentIds: linked('conflict_comments', 'conflict_id', String(row.id)),
    raisedBy: String(row.raised_by), status: row.status as ConflictRecord['status'], resolution: text(row, 'resolution'), resolvedBy: text(row, 'resolved_by'),
    resolvedAt: text(row, 'resolved_at'), createdAt: String(row.created_at),
  };
}

function mapDecision(row: Row): OpenDecision {
  return {
    id: String(row.id), projectId: String(row.project_id), question: String(row.question), commentIds: linked('decision_comments', 'decision_id', String(row.id)),
    conflictId: text(row, 'conflict_id'), raisedBy: String(row.raised_by), status: row.status as OpenDecision['status'], decision: text(row, 'decision'),
    decidedBy: text(row, 'decided_by'), decidedAt: text(row, 'decided_at'), createdAt: String(row.created_at),
  };
}

export interface AddSourceInput {
  projectId: string;
  kind: SourceKind;
  title: string;
  content: string;
  filename?: string | null;
  campaignLabel?: string | null;
  addedBy: string;
}

/**
 * Save a source exactly as received. A `.csv` with a `comment` column also
 * becomes one feedback comment per row (columns: comment, round, author, draft, campaign).
 */
export function addSource(workspaceId: string, input: AddSourceInput, at = now()): { source: SourceRecord; comments: FeedbackComment[] } {
  requireProject(workspaceId, input.projectId);
  if (!KINDS.includes(input.kind)) throw new MaterialsError(`The kind must be one of ${KINDS.join(', ')}.`);
  const title = clean(input.title, 200, 'A title')!;
  const filename = clean(input.filename, 200, 'The filename', false);
  const campaignLabel = clean(input.campaignLabel, 120, 'The campaign label', false);
  const format = formatForFilename(filename);
  if (typeof input.content !== 'string' || !input.content.trim()) throw new MaterialsError('The content is empty.');
  if (Buffer.byteLength(input.content, 'utf8') > MAX_SOURCE_BYTES) throw new MaterialsError(`The content is larger than the ${MAX_SOURCE_BYTES / 1_048_576} MiB limit.`);
  // A CSV without a comment column is still kept as a source; it just yields no comments.
  const parsed = format === 'csv' ? csvRecords(input.content) : null;
  return withTransaction(() => {
    const id = `source_${randomUUID()}`;
    db().prepare(`INSERT INTO source_records(id, workspace_id, project_id, kind, title, filename, format, content, content_sha256, campaign_label, added_by, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, workspaceId, input.projectId, input.kind, title, filename, format, input.content, createHash('sha256').update(input.content).digest('hex'), campaignLabel, input.addedBy, at);
    const comments: FeedbackComment[] = [];
    if (parsed?.header.includes('comment')) {
      parsed.records.forEach((record, position) => {
        if (!record.comment?.trim()) return;
        comments.push(insertComment(workspaceId, {
          projectId: input.projectId, sourceRecordId: id, body: record.comment, reviewRound: record.round || 'unlabelled',
          draftLabel: record.draft || 'unlabelled', author: record.author || `row ${position + 2}`, authorKind: 'human',
          campaignLabel: record.campaign || campaignLabel,
        }, at));
      });
    }
    return { source: readSource(workspaceId, id), comments };
  });
}

export function readSource(workspaceId: string, sourceId: string): SourceRecord {
  const row = db().prepare('SELECT * FROM source_records WHERE id = ? AND workspace_id = ?').get(sourceId, workspaceId) as Row | undefined;
  if (!row) throw new MaterialsError('That source is not in this workspace.');
  return mapSource(row);
}

export interface AddCommentInput {
  projectId: string;
  sourceRecordId: string;
  body: string;
  reviewRound: string;
  draftLabel: string;
  author: string;
  authorKind: 'human' | 'agent';
  campaignLabel?: string | null;
}

function insertComment(workspaceId: string, input: AddCommentInput, at: string): FeedbackComment {
  const source = db().prepare('SELECT project_id FROM source_records WHERE id = ? AND workspace_id = ?').get(input.sourceRecordId, workspaceId) as Row | undefined;
  if (!source || String(source.project_id) !== input.projectId) throw new MaterialsError('A comment must cite a source saved in the same project.');
  const id = `comment_${randomUUID()}`;
  db().prepare(`INSERT INTO feedback_comments(id, workspace_id, project_id, source_record_id, campaign_label, review_round, draft_label, author, author_kind, body, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, workspaceId, input.projectId, input.sourceRecordId, clean(input.campaignLabel, 120, 'The campaign label', false), clean(input.reviewRound, 80, 'The review round')!,
      clean(input.draftLabel, 120, 'The draft label')!, clean(input.author, 120, 'The author')!, input.authorKind === 'agent' ? 'agent' : 'human', clean(input.body, 4_000, 'The comment')!, at);
  return mapComment(db().prepare('SELECT * FROM feedback_comments WHERE id = ?').get(id) as Row);
}

export function addComment(workspaceId: string, input: AddCommentInput, at = now()): FeedbackComment {
  requireProject(workspaceId, input.projectId);
  return withTransaction(() => insertComment(workspaceId, input, at));
}

function requireComments(workspaceId: string, projectId: string, commentIds: unknown, minimum: number): string[] {
  const ids = Array.isArray(commentIds) ? [...new Set(commentIds.map(String))] : [];
  if (ids.length < minimum) throw new MaterialsError(`Cite at least ${minimum} comment${minimum === 1 ? '' : 's'}.`);
  for (const commentId of ids) {
    if (!db().prepare('SELECT 1 FROM feedback_comments WHERE id = ? AND workspace_id = ? AND project_id = ?').get(commentId, workspaceId, projectId)) {
      throw new MaterialsError(`Comment ${commentId} is not in this project.`);
    }
  }
  return ids;
}

/** Record that two or more comments contradict each other. The comments stay exactly as they are. */
export function raiseConflict(workspaceId: string, input: { projectId: string; commentIds: unknown; summary: string; raisedBy: string }, at = now()): ConflictRecord {
  requireProject(workspaceId, input.projectId);
  return withTransaction(() => {
    const ids = requireComments(workspaceId, input.projectId, input.commentIds, 2);
    const id = `conflict_${randomUUID()}`;
    db().prepare(`INSERT INTO conflict_records(id, workspace_id, project_id, summary, raised_by, status, created_at) VALUES(?, ?, ?, ?, ?, 'open', ?)`)
      .run(id, workspaceId, input.projectId, clean(input.summary, 1_000, 'A summary')!, clean(input.raisedBy, 120, 'Who raised it')!, at);
    for (const commentId of ids) db().prepare('INSERT INTO conflict_comments(conflict_id, comment_id) VALUES(?, ?)').run(id, commentId);
    return readConflict(workspaceId, id);
  });
}

/** Record a decision a person still has to make, citing the comments (and conflict) behind it. */
export function raiseDecision(workspaceId: string, input: { projectId: string; question: string; commentIds?: unknown; conflictId?: string | null; raisedBy: string }, at = now()): OpenDecision {
  requireProject(workspaceId, input.projectId);
  return withTransaction(() => {
    const ids = input.commentIds === undefined ? [] : requireComments(workspaceId, input.projectId, input.commentIds, 0);
    const conflictId = input.conflictId ? readConflict(workspaceId, input.conflictId).id : null;
    if (conflictId && readConflict(workspaceId, conflictId).projectId !== input.projectId) throw new MaterialsError('That conflict is in another project.');
    if (!ids.length && !conflictId) throw new MaterialsError('Cite the comments or the conflict behind this decision.');
    const id = `decision_${randomUUID()}`;
    db().prepare(`INSERT INTO open_decisions(id, workspace_id, project_id, question, conflict_id, raised_by, status, created_at) VALUES(?, ?, ?, ?, ?, ?, 'open', ?)`)
      .run(id, workspaceId, input.projectId, clean(input.question, 600, 'The question')!, conflictId, clean(input.raisedBy, 120, 'Who raised it')!, at);
    for (const commentId of ids) db().prepare('INSERT INTO decision_comments(decision_id, comment_id) VALUES(?, ?)').run(id, commentId);
    return readDecision(workspaceId, id);
  });
}

export function readConflict(workspaceId: string, conflictId: string): ConflictRecord {
  const row = db().prepare('SELECT * FROM conflict_records WHERE id = ? AND workspace_id = ?').get(conflictId, workspaceId) as Row | undefined;
  if (!row) throw new MaterialsError('That conflict is not in this workspace.');
  return mapConflict(row);
}

export function readDecision(workspaceId: string, decisionId: string): OpenDecision {
  const row = db().prepare('SELECT * FROM open_decisions WHERE id = ? AND workspace_id = ?').get(decisionId, workspaceId) as Row | undefined;
  if (!row) throw new MaterialsError('That decision is not in this workspace.');
  return mapDecision(row);
}

/** A person settles a conflict. Called only from a signed-in route; no agent tool reaches it. */
export function resolveConflict(workspaceId: string, conflictId: string, input: { resolution: string; resolvedBy: string }, at = now()): ConflictRecord {
  return withTransaction(() => {
    const conflict = readConflict(workspaceId, conflictId);
    if (conflict.status !== 'open') throw new MaterialsError('This conflict is already resolved.');
    db().prepare(`UPDATE conflict_records SET status = 'resolved', resolution = ?, resolved_by = ?, resolved_at = ? WHERE id = ? AND status = 'open'`)
      .run(clean(input.resolution, 1_000, 'The resolution')!, clean(input.resolvedBy, 200, 'Who resolved it')!, at, conflictId);
    return readConflict(workspaceId, conflictId);
  });
}

/** A person records a decision. Called only from a signed-in route; no agent tool reaches it. */
export function decide(workspaceId: string, decisionId: string, input: { decision: string; decidedBy: string }, at = now()): OpenDecision {
  return withTransaction(() => {
    const record = readDecision(workspaceId, decisionId);
    if (record.status !== 'open') throw new MaterialsError('This decision is already recorded.');
    db().prepare(`UPDATE open_decisions SET status = 'decided', decision = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'open'`)
      .run(clean(input.decision, 1_000, 'The decision')!, clean(input.decidedBy, 200, 'Who decided')!, at, decisionId);
    return readDecision(workspaceId, decisionId);
  });
}

export function listMaterials(workspaceId: string, projectId: string): ProjectMaterials {
  requireProject(workspaceId, projectId);
  // Items archived when a person started the flow over stay in the database but out of the flow.
  const all = (table: string) => db().prepare(`SELECT * FROM ${table} WHERE workspace_id = ? AND project_id = ? AND id NOT IN (SELECT item_id FROM archived_items) ORDER BY created_at, rowid`).all(workspaceId, projectId) as Row[];
  return {
    sources: all('source_records').map(mapSource),
    comments: all('feedback_comments').map(mapComment),
    conflicts: all('conflict_records').map(mapConflict),
    decisions: all('open_decisions').map(mapDecision),
  };
}
