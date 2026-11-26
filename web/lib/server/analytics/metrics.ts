import { randomUUID } from 'node:crypto';
import { database as db, transaction as withTransaction } from '@growthx/storage';
import type { MetricInput, MetricName, MetricSource } from './adapters/sources';

// The metrics store. Each row names its source and the source's own ID, so a
// redelivered or re-ingested event is recorded once.

export interface MetricRecord extends MetricInput {
  id: string;
  projectId: string | null;
  opportunityId: string | null;
  campaignId: string | null;
  createdAt: string;
}

export interface MetricScope { projectId?: string | null; opportunityId?: string | null; campaignId?: string | null }

type Row = Record<string, unknown>;

function mapMetric(record: Row): MetricRecord {
  return {
    id: String(record.id), projectId: record.project_id == null ? null : String(record.project_id), opportunityId: record.opportunity_id == null ? null : String(record.opportunity_id),
    campaignId: record.campaign_id == null ? null : String(record.campaign_id), metric: record.metric as MetricName, value: Number(record.value), unit: record.unit == null ? null : String(record.unit),
    source: record.source as MetricSource, sourceRef: String(record.source_ref), occurredAt: String(record.occurred_at), metadata: JSON.parse(String(record.metadata_json)) as Record<string, unknown>, createdAt: String(record.created_at),
  };
}

/** recordMetrics without its own transaction. Returns how many rows were new. */
export function insertMetrics(workspaceId: string, scope: MetricScope, metrics: MetricInput[]): number {
  let added = 0;
  for (const metric of metrics) {
    if (!Number.isFinite(metric.value)) continue;
    added += Number(db().prepare(`INSERT INTO metrics(id, workspace_id, project_id, opportunity_id, campaign_id, metric, value, unit, source, source_ref, occurred_at, metadata_json, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, source, metric, source_ref) DO NOTHING`)
      .run(`metric_${randomUUID()}`, workspaceId, scope.projectId ?? null, scope.opportunityId ?? null, scope.campaignId ?? null, metric.metric, metric.value, metric.unit ?? null,
        metric.source, metric.sourceRef.slice(0, 300), metric.occurredAt, JSON.stringify(metric.metadata ?? {}), new Date().toISOString()).changes);
  }
  return added;
}

export function recordMetrics(workspaceId: string, scope: MetricScope, metrics: MetricInput[]): number {
  return withTransaction(() => insertMetrics(workspaceId, scope, metrics));
}

export function listMetrics(workspaceId: string, filter: MetricScope & { metric?: MetricName } = {}): MetricRecord[] {
  return (db().prepare(`SELECT * FROM metrics WHERE workspace_id = ? AND (? IS NULL OR project_id = ?) AND (? IS NULL OR opportunity_id = ?) AND (? IS NULL OR metric = ?) ORDER BY occurred_at, rowid`)
    .all(workspaceId, filter.projectId ?? null, filter.projectId ?? null, filter.opportunityId ?? null, filter.opportunityId ?? null, filter.metric ?? null, filter.metric ?? null) as Row[]).map(mapMetric);
}

export interface MetricTotals {
  counts: Record<Exclude<MetricName, 'cost'>, number>;
  /** Known spend by currency. Absent currencies mean no recorded cost, not zero. */
  costs: Record<string, number>;
  sources: MetricSource[];
}

export function metricTotals(workspaceId: string, scope: MetricScope = {}): MetricTotals {
  const counts: MetricTotals['counts'] = { registration: 0, attendance: 0, open: 0, click: 0, reply: 0, meeting: 0 };
  const costs: Record<string, number> = {};
  const sources = new Set<MetricSource>();
  for (const item of listMetrics(workspaceId, scope)) {
    sources.add(item.source);
    if (item.metric === 'cost') costs[item.unit ?? 'unknown'] = (costs[item.unit ?? 'unknown'] ?? 0) + item.value;
    else counts[item.metric] += item.value;
  }
  return { counts, costs, sources: [...sources].sort() };
}
