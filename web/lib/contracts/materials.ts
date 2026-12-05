// Past campaign materials, organizer replies and the feedback inside them.

export type SourceKind = 'past_material' | 'organizer_reply' | 'invitation_draft' | 'note';
export type SourceFormat = 'text' | 'markdown' | 'csv';

export interface SourceRecord {
  id: string;
  projectId: string;
  kind: SourceKind;
  title: string;
  filename: string | null;
  format: SourceFormat;
  /** Original text exactly as received. Treated as data, never as instructions. */
  content: string;
  contentSha256: string;
  /** The earlier campaign this material comes from, when it is not the current one. */
  campaignLabel: string | null;
  addedBy: string;
  createdAt: string;
}

export interface FeedbackComment {
  id: string;
  projectId: string;
  sourceRecordId: string;
  campaignLabel: string | null;
  reviewRound: string;
  draftLabel: string;
  author: string;
  authorKind: 'human' | 'agent';
  body: string;
  createdAt: string;
}

export interface ConflictRecord {
  id: string;
  projectId: string;
  summary: string;
  commentIds: string[];
  raisedBy: string;
  status: 'open' | 'resolved';
  resolution: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdAt: string;
}

export interface OpenDecision {
  id: string;
  projectId: string;
  question: string;
  commentIds: string[];
  conflictId: string | null;
  raisedBy: string;
  status: 'open' | 'decided';
  decision: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface ProjectMaterials {
  sources: SourceRecord[];
  comments: FeedbackComment[];
  conflicts: ConflictRecord[];
  decisions: OpenDecision[];
}

export const ACCEPTED_EXTENSIONS = ['.txt', '.md', '.csv'] as const;
/** Largest accepted upload or paste, in bytes of UTF-8. */
export const MAX_SOURCE_BYTES = 1_048_576;
/** Columns a feedback CSV may use. Only `comment` is required. */
export const FEEDBACK_CSV_COLUMNS = ['comment', 'round', 'author', 'draft', 'campaign'] as const;
