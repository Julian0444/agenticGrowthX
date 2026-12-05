'use client';
import { useState } from 'react';
import type { FeedbackComment, SourceKind, SourceRecord } from '@/lib/contracts/materials';
import { postJson, send } from './request';

// Two ways in: upload a file (a feedback CSV becomes one comment per row), or
// type a single comment. A typed comment is saved as a note first, so it
// cites a source like every other comment.

const KIND_LABEL: Record<SourceKind, string> = { past_material: 'Past campaign material', organizer_reply: 'Organizer reply', invitation_draft: 'Invitation draft', note: 'Note' };

export interface UploadReceipt { title: string; detail: string }

export function receiptFor(name: string, comments: FeedbackComment[]): UploadReceipt {
  if (!comments.length) return { title: `Uploaded ${name}`, detail: 'Saved as a document. It had no comment column, so no feedback comments were added.' };
  const earlier = comments.filter(item => item.campaignLabel).length;
  const parts = [earlier && `${earlier} from earlier campaigns`, comments.length - earlier && `${comments.length - earlier} for this campaign`].filter(Boolean).join(', ');
  return { title: `Uploaded ${name}: ${comments.length} comment${comments.length === 1 ? '' : 's'} added`, detail: parts ? `${parts[0].toUpperCase()}${parts.slice(1)}.` : '' };
}

export function AddFeedback({ base, defaultDraft, onDone, run, onAdded }: {
  base: string;
  defaultDraft: string;
  onDone: () => Promise<unknown>;
  run: (action: () => Promise<unknown>, done: string) => Promise<boolean>;
  onAdded?: (receipt: UploadReceipt) => void;
}) {
  const [kind, setKind] = useState<SourceKind>('past_material');
  const [uploading, setUploading] = useState('');
  const [receipt, setReceipt] = useState<UploadReceipt | null>(null);
  const [comment, setComment] = useState({ body: '', author: '', campaign: '', round: '1', draft: '' });

  const upload = async (file: File) => {
    const form = new FormData();
    form.set('file', file); form.set('kind', kind); form.set('title', file.name);
    setUploading(file.name); setReceipt(null);
    let added: FeedbackComment[] = [];
    const ok = await run(async () => { added = (await send<{ comments: FeedbackComment[] }>(base, { method: 'POST', body: form })).comments ?? []; }, `Saved ${file.name}.`);
    setUploading('');
    if (ok) { const next = receiptFor(file.name, added); setReceipt(next); onAdded?.(next); }
  };

  const addComment = async () => {
    const draft = comment.draft.trim() || defaultDraft;
    const author = comment.author.trim();
    const ok = await run(async () => {
      const saved = await send<{ source: SourceRecord }>(base, postJson({ kind: 'note', title: `Comment from ${author || 'you'}`, content: comment.body, campaignLabel: comment.campaign.trim() }));
      await send(`${base}/comments`, postJson({ sourceRecordId: saved.source.id, body: comment.body, author, reviewRound: comment.round.trim() || '1', draftLabel: draft, campaignLabel: comment.campaign.trim() }));
    }, 'Comment added.');
    if (ok) {
      const next = { title: `Comment from ${author || 'you'} added`, detail: comment.campaign.trim() ? `Filed under ${comment.campaign.trim()}.` : 'Filed under this campaign.' };
      setComment(current => ({ ...current, body: '' })); setReceipt(next); onAdded?.(next); await onDone();
    }
  };

  return <div className="tg-add-feedback">
    {receipt && <p className="tg-receipt" role="status"><b>✓ {receipt.title}</b>{receipt.detail && <span>{receipt.detail}</span>}</p>}
    <label className="tg-add-upload" data-busy={Boolean(uploading)}>
      <span>{uploading ? `Uploading ${uploading}…` : 'Upload a feedback CSV or a text file'}</span>
      <small>Columns: <code>round, author, draft, campaign, comment</code>. One comment per row. Leave <code>campaign</code> empty for this campaign.</small>
      <input type="file" disabled={Boolean(uploading)} accept=".txt,.md,.csv,text/plain,text/markdown,text/csv" onChange={event => { const file = event.target.files?.[0]; if (file) void upload(file); event.target.value = ''; }} />
      <span className="tg-add-kind">Saved as <select aria-label="Kind" value={kind} onChange={event => setKind(event.target.value as SourceKind)}>{(Object.keys(KIND_LABEL) as SourceKind[]).map(value => <option key={value} value={value}>{KIND_LABEL[value]}</option>)}</select></span>
    </label>
    <form className="tg-add-comment" onSubmit={event => { event.preventDefault(); void addComment(); }}>
      <label>Or type one comment<textarea value={comment.body} onChange={event => setComment({ ...comment, body: event.target.value })} placeholder="e.g. Move the date to the top" rows={2} required maxLength={4000} /></label>
      <div className="tg-add-row">
        <input aria-label="Author" placeholder="Author" value={comment.author} onChange={event => setComment({ ...comment, author: event.target.value })} maxLength={120} />
        <button type="submit" className="tg-secondary" disabled={!comment.body.trim()}>Add comment</button>
      </div>
      <details>
        <summary>Campaign, round and draft</summary>
        <div className="tg-add-row">
          <input aria-label="Earlier campaign" placeholder="Earlier campaign (empty: this one)" value={comment.campaign} onChange={event => setComment({ ...comment, campaign: event.target.value })} maxLength={120} />
          <input aria-label="Review round" placeholder="Round" value={comment.round} onChange={event => setComment({ ...comment, round: event.target.value })} maxLength={80} />
          <input aria-label="Draft" placeholder={defaultDraft} value={comment.draft} onChange={event => setComment({ ...comment, draft: event.target.value })} maxLength={120} />
        </div>
      </details>
    </form>
  </div>;
}
