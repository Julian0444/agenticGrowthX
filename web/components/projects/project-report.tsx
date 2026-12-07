'use client';
import { useCallback, useEffect, useState } from 'react';
import { workspaceHeaders } from '@/lib/client/workspace-request';
import type { ProjectReport, ReportMetrics, WorkspacePreference } from '@/lib/contracts/report';

// The post-event report: what the sources recorded, the ratios that are
// known, the Analyst's reading, and what the next project will start from.
// A ratio is shown only when both of its numbers are known; nothing is ROI.

interface ReportResponse { report: ProjectReport | null; current: ReportMetrics; preferences: WorkspacePreference[] }

const COUNT_LABELS: Array<[keyof ReportMetrics['totals']['counts'], string]> = [
  ['registration', 'Registrations'], ['attendance', 'Checked in'], ['reply', 'Replies'], ['meeting', 'Meetings'], ['open', 'Email opens'], ['click', 'Link clicks'],
];

const money = (value: number, currency: string) => new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: value < 100 ? 2 : 0 }).format(value);

export function ProjectReportView({ projectId }: { projectId: string }) {
  const [data, setData] = useState<ReportResponse | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => fetch(`/api/projects/${encodeURIComponent(projectId)}/report`, { cache: 'no-store', headers: workspaceHeaders() })
    .then(async response => { const body = await response.json(); if (!response.ok) throw new Error(body.error || 'The report could not be loaded.'); return body as ReportResponse; }), [projectId]);
  useEffect(() => {
    let cancelled = false;
    load()
      .then(body => { if (!cancelled) setData(body); })
      .catch(caught => { if (!cancelled) setError(caught instanceof Error ? caught.message : 'The report could not be loaded.'); });
    return () => { cancelled = true; };
  }, [load]);
  const review = async (id: string, action: 'approve' | 'reject') => {
    try {
      const response = await fetch(`/api/preferences/${encodeURIComponent(id)}/${action}`, { method: 'POST', cache: 'no-store', headers: { ...workspaceHeaders(), 'content-type': 'application/json' }, body: '{}' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'The preference could not be updated.');
      setData(await load());
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'The preference could not be updated.'); }
  };

  if (error) return <p className="tg-report-error" role="alert">{error}</p>;
  if (!data) return <p className="tg-report-loading">Loading the report…</p>;
  const metrics = data.report?.metrics ?? data.current;
  const costs = Object.entries(metrics.totals.costs).filter(([currency]) => currency !== 'unknown');
  return <article className="tg-report" aria-label="Post-event report">
    <header><h2>What happened.</h2><p>{data.report ? `Written by the Analyst on ${new Date(data.report.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}. Numbers come from ${metrics.totals.sources.join(', ') || 'no connected source'}.` : 'No report yet. These are the numbers recorded so far.'}</p></header>
    <dl className="tg-report-tiles">
      {COUNT_LABELS.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{metrics.totals.counts[key]}</dd></div>)}
      <div><dt>Recorded spend</dt><dd>{costs.length ? costs.map(([currency, value]) => money(value, currency)).join(' + ') : 'Unknown'}</dd></div>
      <div><dt>Cost per registration</dt><dd>{metrics.costPerRegistration ? money(metrics.costPerRegistration.value, metrics.costPerRegistration.currency) : 'Unknown'}</dd></div>
      <div><dt>Cost per meeting</dt><dd>{metrics.costPerMeeting ? money(metrics.costPerMeeting.value, metrics.costPerMeeting.currency) : 'Unknown'}</dd></div>
    </dl>
    {metrics.notes.length > 0 && <ul className="tg-report-notes">{metrics.notes.map(note => <li key={note}>{note}</li>)}</ul>}
    {data.report && <section className="tg-report-reading">
      <p>{data.report.summary}</p>
      {data.report.highlights.length > 0 && <><h3>What worked</h3><ul>{data.report.highlights.map(item => <li key={item}>{item}</li>)}</ul></>}
      {data.report.lessons.length > 0 && <><h3>Lessons</h3><ul>{data.report.lessons.map(item => <li key={item}>{item}</li>)}</ul></>}
    </section>}
    <section className="tg-report-learned">
      <h3>Your next project starts from</h3>
      {data.preferences.length ? <ul>{data.preferences.map(item => <li key={item.id} data-review={item.review}>
        <strong>{item.statement}</strong><span>{item.evidence}</span>
        {item.review === 'proposed' && <span className="tg-report-review">Proposed by the Analyst; later projects use it only after you approve it.
          <button type="button" className="tg-primary" onClick={() => void review(item.id, 'approve')}>Approve</button>
          <button type="button" className="tg-secondary" onClick={() => void review(item.id, 'reject')}>Reject</button></span>}
        {item.review === 'rejected' && <span className="tg-report-review">Rejected; later projects do not use it.</span>}
      </li>)}</ul> : <p>No learned preferences yet.</p>}
    </section>
  </article>;
}
