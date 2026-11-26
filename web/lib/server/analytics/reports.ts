import { randomUUID } from 'node:crypto';
import { database as db } from '@growthx/storage';
import type { ProjectReport, Ratio, ReportMetrics, WorkspacePreference } from '../../contracts/report';
import { metricTotals } from './metrics';

export type { ProjectReport, ReportMetrics, WorkspacePreference };

// Post-event reports and learned preferences. Ratios are computed here, and
// only when both numbers are known: a cost per registration needs recorded
// spend in one currency and at least one registration. Nothing here is ROI.

function ratio(costs: Record<string, number>, count: number, what: string, notes: string[]): Ratio | null {
  const currencies = Object.keys(costs).filter(key => key !== 'unknown');
  if (!currencies.length) { notes.push(`Cost per ${what} is unknown: no spend is recorded.`); return null; }
  if (currencies.length > 1) { notes.push(`Cost per ${what} is not shown: spend is in more than one currency.`); return null; }
  if (count <= 0) { notes.push(`Cost per ${what} is unknown: no ${what}s are recorded for this project.`); return null; }
  return { value: Math.round((costs[currencies[0]] / count) * 100) / 100, currency: currencies[0] };
}

export function reportMetrics(workspaceId: string, projectId: string): ReportMetrics {
  const totals = metricTotals(workspaceId, { projectId });
  const notes: string[] = [];
  return {
    totals,
    costPerRegistration: ratio(totals.costs, totals.counts.registration, 'registration', notes),
    costPerMeeting: ratio(totals.costs, totals.counts.meeting, 'meeting', notes),
    notes,
  };
}

type Row = Record<string, unknown>;
const list = (value: unknown) => (Array.isArray(value) ? value : []).map(String);

function mapReport(record: Row): ProjectReport {
  const sections = JSON.parse(String(record.sections_json)) as { highlights?: unknown; lessons?: unknown };
  return {
    id: String(record.id), projectId: String(record.project_id), summary: String(record.summary), highlights: list(sections.highlights), lessons: list(sections.lessons),
    metrics: JSON.parse(String(record.metrics_json)) as ReportMetrics, createdBy: String(record.created_by), createdAt: String(record.created_at),
  };
}

/** Save a report with the numbers as they are now (call inside a transaction). */
export function insertReport(workspaceId: string, input: { projectId: string; summary: string; highlights: string[]; lessons: string[]; createdBy: string }): ProjectReport {
  const id = `report_${randomUUID()}`;
  db().prepare(`INSERT INTO project_reports(id, workspace_id, project_id, summary, sections_json, metrics_json, created_by, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, workspaceId, input.projectId, input.summary, JSON.stringify({ highlights: input.highlights, lessons: input.lessons }), JSON.stringify(reportMetrics(workspaceId, input.projectId)), input.createdBy, new Date().toISOString());
  return mapReport(db().prepare('SELECT * FROM project_reports WHERE id = ?').get(id) as Row);
}

export function latestReport(workspaceId: string, projectId: string): ProjectReport | null {
  const record = db().prepare('SELECT * FROM project_reports WHERE workspace_id = ? AND project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(workspaceId, projectId) as Row | undefined;
  return record ? mapReport(record) : null;
}

function mapPreference(record: Row): WorkspacePreference {
  return {
    id: String(record.id), statement: String(record.statement), evidence: String(record.evidence), sourceProjectId: record.source_project_id == null ? null : String(record.source_project_id),
    status: record.status as WorkspacePreference['status'], createdAt: String(record.created_at),
  };
}

export function insertPreference(workspaceId: string, input: { statement: string; evidence: string; sourceProjectId: string | null }): WorkspacePreference {
  const existing = db().prepare(`SELECT * FROM workspace_preferences WHERE workspace_id = ? AND status = 'active' AND lower(statement) = lower(?)`).get(workspaceId, input.statement) as Row | undefined;
  if (existing) return mapPreference(existing);
  const id = `pref_${randomUUID()}`;
  const timestamp = new Date().toISOString();
  db().prepare(`INSERT INTO workspace_preferences(id, workspace_id, statement, evidence, source_project_id, status, created_at, updated_at) VALUES(?, ?, ?, ?, ?, 'active', ?, ?)`)
    .run(id, workspaceId, input.statement, input.evidence, input.sourceProjectId, timestamp, timestamp);
  return mapPreference(db().prepare('SELECT * FROM workspace_preferences WHERE id = ?').get(id) as Row);
}

export function retirePreference(workspaceId: string, preferenceId: string): boolean {
  return Number(db().prepare(`UPDATE workspace_preferences SET status = 'retired', updated_at = ? WHERE id = ? AND workspace_id = ? AND status = 'active'`).run(new Date().toISOString(), preferenceId, workspaceId).changes) > 0;
}

export function listPreferences(workspaceId: string, options: { includeRetired?: boolean } = {}): WorkspacePreference[] {
  return (db().prepare(`SELECT * FROM workspace_preferences WHERE workspace_id = ? AND (? = 1 OR status = 'active') ORDER BY created_at, rowid`).all(workspaceId, options.includeRetired ? 1 : 0) as Row[]).map(mapPreference);
}

/** Which active preferences a piece of text cites, by ID or by quoting the statement. */
export function citedPreferences(text: string, preferences: WorkspacePreference[]): string[] {
  const lower = text.toLowerCase();
  return preferences.filter(item => lower.includes(item.id.toLowerCase()) || lower.includes(item.statement.toLowerCase().replace(/[.]$/, ''))).map(item => item.id);
}
