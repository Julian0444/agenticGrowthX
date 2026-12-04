'use client';
import { useEffect, useState } from 'react';
import { workspaceHeaders } from '@/lib/client/workspace-request';
import type { EventResults } from '@/lib/contracts/event-results';

// What the team has produced for this event: who to contact, what is waiting
// for approval, and the promotion calendar. Refreshes while the panel is open.

const STATUS: Record<string, string> = {
  pending: 'Waiting for you', approved: 'Approved', rejected: 'Rejected', expired: 'Expired', executed: 'Done', failed: 'Failed',
  pending_approval: 'Waiting for you', draft: 'Written, not sent for approval', not_written: 'Not written yet', scheduled: 'Scheduled', done: 'Done', cancelled: 'Cancelled',
};
const KIND: Record<string, string> = { send_email: 'Email', post_social: 'Post', publish_event: 'Event page' };
const day = (value: string | null) => value ? new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : 'Not scheduled';
const host = (url: string) => { try { return new URL(url).host.replace(/^www\./, ''); } catch { return url; } };

export function EventResultsView({ opportunityId, onOpenApprovals }: { opportunityId: string; onOpenApprovals?: () => void }) {
  const [results, setResults] = useState<EventResults | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = () => fetch(`/api/opportunities/${encodeURIComponent(opportunityId)}/results`, { cache: 'no-store', headers: workspaceHeaders() })
      .then(response => response.ok ? response.json() as Promise<EventResults> : null)
      .then(body => { if (!cancelled && body) setResults(body); })
      .catch(() => undefined);
    void load();
    const timer = setInterval(load, 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [opportunityId]);
  if (!results) return null;
  const waiting = results.approvals.filter(item => item.status === 'pending').length;
  const empty = !results.contacts.length && !results.approvals.length && !results.campaigns.length;
  return <section className="tg-event-results" aria-label="Results for this event">
    <span className="tg-overline">Results</span>
    {empty && <p className="tg-muted">Nothing yet. Use the buttons above; results appear here as the team finishes.</p>}
    {results.contacts.length > 0 && <><h4>People to contact ({results.contacts.length})</h4><ul>{results.contacts.map(contact => <li key={contact.id}>
      <strong>{contact.organization}</strong>{contact.name ? ` · ${contact.name}` : ''}<span>{contact.address ?? 'No email'}{contact.suppressed ? ' · unsubscribed' : ''}</span>
      <a href={contact.sourceUrl} target="_blank" rel="noreferrer noopener">Source: {host(contact.sourceUrl)}</a>
    </li>)}</ul></>}
    {results.approvals.length > 0 && <><h4>Emails and posts ({results.approvals.length}){waiting > 0 && onOpenApprovals && <button type="button" className="tg-link" onClick={onOpenApprovals}>Review {waiting} in Approvals</button>}</h4><ul>{results.approvals.map(item => <li key={item.id}>
      <strong>{KIND[item.kind] ?? item.kind}{item.recipient ? ` to ${item.recipient}` : item.channel ? ` on ${item.channel}` : ''}</strong>
      <span>{STATUS[item.status] ?? item.status}{item.scheduledFor ? ` · ${day(item.scheduledFor)}` : ''}</span>
      <em>{item.summary}</em>
    </li>)}</ul></>}
    {results.campaigns.map(campaign => <div key={campaign.id}><h4>Promotion: {campaign.name}</h4><p className="tg-muted">Event {day(campaign.eventDate)}{campaign.eventLocation ? ` · ${campaign.eventLocation}` : ''}. Nothing is posted; approved posts become copy-ready reminders.</p>
      <ul className="tg-event-calendar">{campaign.slots.map(slot => <li key={slot.slotKey}><span>{day(slot.scheduledFor)}</span><strong>{slot.channel}</strong><span>{slot.slotKey.split(':')[1]?.replace(/_/g, ' ')}</span><em>{STATUS[slot.status] ?? slot.status}</em></li>)}</ul>
    </div>)}
  </section>;
}
