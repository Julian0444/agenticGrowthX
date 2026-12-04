'use client';
import { useState } from 'react';
import type { SourceKind, SourceRecord } from '@/lib/contracts/materials';
import { postJson, send } from './request';

// Two ways in: upload a file (a feedback CSV becomes one comment per row), or
// type a single comment. A typed comment is saved as a note first, so it
// cites a source like every other comment.

const KIND_LABEL: Record<SourceKind, string> = { past_material: 'Past campaign material', organizer_reply: 'Organizer reply', invitation_draft: 'Invitation draft', note: 'Note' };

export function AddFeedback({ base, defaultDraft, onDone, run }: {
  base: string;
  defaultDraft: string;
  onDone: () => Promise<unknown>;
  run: (action: () => Promise<unknown>, done: string) => Promise<boolean>;
}) {
  const [kind, setKind] = useState<SourceKind>('past_material');
  const [comment, setComment] = useState({ body: '', author: '', campaign: '', round: '1', draft: '' });

  const upload = (file: File) => {
    const form = new FormData();
    form.set('file', file); form.set('kind', kind); form.set('title', file.name);
    return run(() => send(base, { method: 'POST', body: form }), `Saved ${file.name}.`);
  };

  const addComment = async () => {
    const draft = comment.draft.trim() || defaultDraft;
    const author = comment.author.trim();
    const ok = await run(async () => {
      const saved = await send<{ source: SourceRecord }>(base, postJson({ kind: 'note', title: `Comment from ${author || 'you'}`, content: comment.body, campaignLabel: comment.campaign.trim() }));
      await send(`${base}/comments`, postJson({ sourceRecordId: saved.source.id, body: comment.body, author, reviewRound: comment.round.trim() || '1', draftLabel: draft, campaignLabel: comment.campaign.trim() }));
    }, 'Comment added.');
    if (ok) { setComment(current => ({ ...current, body: '' })); await onDone(); }
  };

  return <div className="tg-add-feedback">
    <label className="tg-add-upload">
      <span>Upload a feedback CSV or a text file</span>
      <small>Columns: <code>round, author, draft, campaign, comment</code>. One comment per row. Leave <code>campaign</code> empty for this campaign.</small>
      <input type="file" accept=".txt,.md,.csv,text/plain,text/markdown,text/csv" onChange={event => { const file = event.target.files?.[0]; if (file) void upload(file); event.target.value = ''; }} />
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
