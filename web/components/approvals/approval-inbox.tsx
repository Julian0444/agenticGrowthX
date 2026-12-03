'use client';
import { useState } from 'react';
import { ApprovalCard } from './approval-card';
import type { ApprovalItem } from './use-approvals';
import './approvals.css';

// Everything the team wants to do that leaves the app waits here. Nothing is
// sent, published or paid until a person approves the exact content.

export function ApprovalInbox({ approvals, courseMode = true, error, onDecide, onRevise }: {
  approvals: ApprovalItem[];
  courseMode?: boolean;
  error: string;
  onDecide: (id: string, decision: 'approved' | 'rejected', note?: string) => Promise<string>;
  onRevise: (id: string, subject: string, body: string) => Promise<unknown>;
}) {
  // The card leaves the waiting list once decided, so the outcome is shown here.
  const [notice, setNotice] = useState('');
  const decide = async (id: string, decision: 'approved' | 'rejected', note?: string) => {
    const text = await onDecide(id, decision, note);
    setNotice(text);
    return text;
  };
  const pending = approvals.filter(item => item.status === 'pending');
  const recent = approvals.filter(item => item.status !== 'pending' && item.status !== 'superseded').slice(0, 8);
  return <div className="tg-approvals">
    <div className="tg-approvals-heading"><h2>Approvals.</h2><p>Nothing is sent until you approve it. Edit an email to change exactly what goes out.</p>{courseMode && <p className="tg-approvals-course-mode" role="note">Course mode: approved actions are simulated. Nothing is sent or published.</p>}</div>
    {error && <p className="tg-approval-error" role="alert">{error}</p>}
    {notice && <p className="tg-approvals-notice" role="status">{notice}</p>}
    {pending.length === 0 ? <p className="tg-approvals-empty">Nothing is waiting for you.</p>
      : <section aria-label="Waiting for approval" className="tg-approvals-list">{pending.map(item => <ApprovalCard key={item.id} approval={item} onDecide={(decision, note) => decide(item.id, decision, note)} onRevise={(subject, body) => onRevise(item.id, subject, body)} />)}</section>}
    {recent.length > 0 && <section aria-label="Recent decisions" className="tg-approvals-recent">
      <h3>Recent</h3>
      <ul>{recent.map(item => <li key={item.id} data-status={item.status}>
        <span>{item.summary}</span>
        <span>{item.status === 'executed' ? (item.execution?.result?.mode === 'copy_ready' ? 'Ready to post · you post it' : item.execution?.simulated ? 'Run in demo mode · not delivered' : 'Sent') : item.status === 'failed' ? 'Failed' : item.status === 'approved' ? 'Approved · scheduled' : item.status.charAt(0).toUpperCase() + item.status.slice(1)}</span>
      </li>)}</ul>
    </section>}
  </div>;
}
