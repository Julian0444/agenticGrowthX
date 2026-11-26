'use client';
import { useState } from 'react';
import { Check, Mail, Pencil, X } from 'lucide-react';
import type { ApprovalItem } from './use-approvals';

// One pending action, shown exactly as it would run: the content, the
// recipient, the account it is sent from, when, and what it costs.

const KIND_LABEL: Record<ApprovalItem['kind'], string> = { send_email: 'Email', publish_event: 'Publish event page', post_social: 'Social post' };

const STATUS_LABEL: Record<ApprovalItem['status'], string> = {
  pending: 'Waiting for you', approved: 'Approved', rejected: 'Rejected', expired: 'Expired', superseded: 'Replaced by an edit', executed: 'Done', failed: 'Failed',
};

function when(value: string | null): string {
  if (!value) return 'Right after you approve';
  return new Date(value).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function costText(cost: ApprovalItem['cost']): string {
  return cost ? `${cost.amount.toLocaleString('en-US')} ${cost.currency}` : 'No cost';
}

export function ApprovalCard({ approval, onDecide, onRevise }: {
  approval: ApprovalItem;
  onDecide: (decision: 'approved' | 'rejected', note?: string) => Promise<string>;
  onRevise: (subject: string, body: string) => Promise<unknown>;
}) {
  const payload = approval.payload as { subject?: string; body?: string; to?: string };
  const [editing, setEditing] = useState(false);
  const [subject, setSubject] = useState(payload.subject ?? '');
  const [body, setBody] = useState(payload.body ?? '');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const pending = approval.status === 'pending';

  const run = async (action: () => Promise<string | unknown>) => {
    setBusy(true); setError('');
    try { const result = await action(); if (typeof result === 'string') setMessage(result); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'That did not work. Try again.'); }
    finally { setBusy(false); }
  };

  return <article className="tg-approval-card" data-status={approval.status} aria-label={`${KIND_LABEL[approval.kind]} to ${approval.recipient ?? 'no recipient'}`}>
    <header className="tg-approval-head">
      <span className="tg-approval-kind"><Mail size={13} aria-hidden="true" />{KIND_LABEL[approval.kind]}</span>
      <span className="tg-approval-status">{STATUS_LABEL[approval.status]}</span>
    </header>
    <dl className="tg-approval-facts">
      <div><dt>To</dt><dd>{approval.recipient ?? '—'}</dd></div>
      <div><dt>From</dt><dd>{approval.account}</dd></div>
      <div><dt>When</dt><dd>{when(approval.scheduledFor)}</dd></div>
      <div><dt>Cost</dt><dd>{costText(approval.cost)}</dd></div>
    </dl>
    {editing ? <form className="tg-approval-edit" onSubmit={event => { event.preventDefault(); void run(async () => { await onRevise(subject, body); setEditing(false); return 'Saved. The edited email needs your approval.'; }); }}>
      <label>Subject<input value={subject} onChange={event => setSubject(event.target.value)} maxLength={300} required /></label>
      <label>Email<textarea value={body} onChange={event => setBody(event.target.value)} rows={8} maxLength={20000} required /></label>
      <div className="tg-approval-actions"><button type="submit" className="tg-primary" disabled={busy}>Save edit</button><button type="button" className="tg-secondary" disabled={busy} onClick={() => { setEditing(false); setSubject(payload.subject ?? ''); setBody(payload.body ?? ''); }}>Cancel</button></div>
    </form> : <div className="tg-approval-content">
      <p className="tg-approval-subject">{payload.subject}</p>
      <pre className="tg-approval-body">{payload.body}</pre>
      {approval.kind === 'send_email' && <p className="tg-approval-note">When sent, a standard footer with your postal address and an unsubscribe link is added below this text.</p>}
    </div>}
    {pending && !editing && <div className="tg-approval-actions">
      <button type="button" className="tg-primary" disabled={busy} onClick={() => void run(() => onDecide('approved'))}><Check size={14} aria-hidden="true" />Approve</button>
      {approval.kind === 'send_email' && <button type="button" className="tg-secondary" disabled={busy} onClick={() => setEditing(true)}><Pencil size={13} aria-hidden="true" />Edit</button>}
      <button type="button" className="tg-secondary" disabled={busy} onClick={() => void run(() => onDecide('rejected'))}><X size={13} aria-hidden="true" />Reject</button>
    </div>}
    {approval.execution && <p className="tg-approval-result">{approval.execution.status === 'succeeded' ? (approval.execution.result?.mode === 'copy_ready' ? 'Ready to post: copy the text above and post it yourself.' : approval.execution.simulated ? 'Run with the demo provider: nothing was delivered.' : `Sent from ${approval.account}.`) : approval.execution.status === 'failed' ? `Sending failed: ${approval.execution.error ?? 'the provider refused it'}.` : 'Sending…'}</p>}
    {message && <p className="tg-approval-result" role="status">{message}</p>}
    {error && <p className="tg-approval-error" role="alert">{error}</p>}
  </article>;
}
