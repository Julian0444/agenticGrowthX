import { database as db } from '@growthx/storage';
import { metricsFromHubspotMeetings, metricsFromLumaGuests, type MetricInput } from './adapters/sources';
import type { MetricConnectors } from './connectors';
import { insertMetrics, recordMetrics } from './metrics';

// Turning what happened into metrics, for one workspace:
//  - replies: every inbound outreach message (from our own records);
//  - known spend: executed approvals that carried a cost;
//  - registrations and check-ins: guest lists of events published to Luma;
//  - meetings: HubSpot, when a token is configured (workspace-wide).

export interface IngestResult { added: number; errors: string[] }

export async function ingestWorkspaceMetrics(workspaceId: string, connectors: MetricConnectors = {}, now: Date = new Date()): Promise<IngestResult> {
  const errors: string[] = [];
  let added = 0;

  const replies = db().prepare(`SELECT m.id, m.received_at, m.simulated, t.project_id, t.opportunity_id FROM messages m JOIN outreach_threads t ON t.id = m.thread_id
    WHERE m.workspace_id = ? AND m.direction = 'inbound'`).all(workspaceId) as Array<Record<string, unknown>>;
  for (const reply of replies) {
    added += recordMetrics(workspaceId, { projectId: reply.project_id as string | null, opportunityId: reply.opportunity_id as string | null }, [{
      metric: 'reply', value: 1, source: 'email', sourceRef: String(reply.id), occurredAt: String(reply.received_at ?? now.toISOString()), metadata: { simulated: Number(reply.simulated) === 1 },
    }]);
  }

  const spent = db().prepare(`SELECT a.id, a.cost_json, a.project_id, a.opportunity_id, e.finished_at FROM approval_requests a JOIN executions e ON e.approval_id = a.id
    WHERE a.workspace_id = ? AND e.status = 'succeeded' AND e.simulated = 0 AND a.cost_json IS NOT NULL`).all(workspaceId) as Array<Record<string, unknown>>;
  for (const item of spent) {
    const cost = JSON.parse(String(item.cost_json)) as { amount: number; currency: string };
    added += recordMetrics(workspaceId, { projectId: item.project_id as string | null, opportunityId: item.opportunity_id as string | null }, [{
      metric: 'cost', value: cost.amount, unit: cost.currency, source: 'approval', sourceRef: String(item.id), occurredAt: String(item.finished_at ?? now.toISOString()),
    }]);
  }

  if (connectors.lumaGuests) {
    const published = db().prepare(`SELECT a.project_id, a.opportunity_id, e.external_id FROM approval_requests a JOIN executions e ON e.approval_id = a.id
      WHERE a.workspace_id = ? AND a.kind = 'publish_event' AND e.status = 'succeeded' AND e.simulated = 0 AND e.external_id IS NOT NULL`).all(workspaceId) as Array<Record<string, unknown>>;
    for (const event of published) {
      const eventId = String(event.external_id);
      try {
        const pages = await connectors.lumaGuests(eventId);
        const metrics: MetricInput[] = pages.flatMap(page => metricsFromLumaGuests(page, eventId));
        const campaign = db().prepare(`SELECT id FROM campaigns WHERE workspace_id = ? AND opportunity_id = ? ORDER BY created_at DESC LIMIT 1`).get(workspaceId, String(event.opportunity_id ?? "")) as { id: string } | undefined;
        added += recordMetrics(workspaceId, { projectId: event.project_id as string | null, opportunityId: event.opportunity_id as string | null, campaignId: campaign?.id ?? null }, metrics);
      } catch (error) { errors.push(error instanceof Error ? error.message : 'The Luma guest list could not be read.'); }
    }
  }

  if (connectors.hubspotMeetings) {
    try {
      const since = new Date(now.getTime() - 90 * 86_400_000).toISOString();
      const pages = await connectors.hubspotMeetings(since);
      added += recordMetrics(workspaceId, {}, pages.flatMap(page => metricsFromHubspotMeetings(page)));
    } catch (error) { errors.push(error instanceof Error ? error.message : 'HubSpot meetings could not be read.'); }
  }
  return { added, errors };
}

/** Record opens and clicks from the email webhook against the outbound message's project. Call inside a transaction. */
export function recordEmailEvent(metric: MetricInput): number {
  const emailId = typeof metric.metadata?.emailId === 'string' ? metric.metadata.emailId : null;
  if (!emailId) return 0;
  const sent = db().prepare(`SELECT m.workspace_id, t.project_id, t.opportunity_id FROM messages m JOIN outreach_threads t ON t.id = m.thread_id
    WHERE m.direction = 'outbound' AND m.provider_message_id IN (?, ?, ?)`).get(emailId, `resend:${emailId}`, `gmail:${emailId}`) as Record<string, unknown> | undefined;
  if (!sent) return 0;
  return insertMetrics(String(sent.workspace_id), { projectId: sent.project_id as string | null, opportunityId: sent.opportunity_id as string | null }, [metric]);
}
