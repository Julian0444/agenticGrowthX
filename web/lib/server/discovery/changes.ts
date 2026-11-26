import { database as db } from '@growthx/storage';
import type { DiscoveredEvent } from '../../contracts/discovery';
import type { FireTriggerResult } from '../../contracts/trigger';
import { claimChangedTrigger } from '../pipeline/triggers';
import { applyTrigger } from '../workspace/repository';
import { sameClaimValue, type ObservationResult } from './store';

// Which projects depend on a discovered event, and waking them when a source
// reports a different date or venue. Call these inside a transaction.

/** Fields whose change invalidates plans that rely on the event. */
export const CHANGE_FIELDS = ['startsOn', 'endsOn', 'venue'] as const;

export interface EventChange {
  field: typeof CHANGE_FIELDS[number];
  previous: string;
  current: string;
  sourceUrl: string;
}

/** Record that a project found or relies on an event. Repeating it is a no-op. */
export function linkProjectEvent(workspaceId: string, projectId: string, eventId: string): void {
  db().prepare(`INSERT INTO project_discovered_events(workspace_id, project_id, discovered_event_id, created_at) VALUES(?, ?, ?, ?)
    ON CONFLICT(project_id, discovered_event_id) DO NOTHING`).run(workspaceId, projectId, eventId, new Date().toISOString());
}

/** Active or paused projects linked to an event (paused ones get an ignored trigger as the log entry). */
export function dependentProjects(workspaceId: string, eventId: string): string[] {
  const records = db().prepare(`SELECT p.id FROM project_discovered_events l JOIN projects p ON p.id = l.project_id AND p.workspace_id = l.workspace_id
    WHERE l.workspace_id = ? AND l.discovered_event_id = ? AND p.status IN ('active', 'paused') ORDER BY l.created_at, p.id`).all(workspaceId, eventId) as Array<{ id: string }>;
  return records.map(record => String(record.id));
}

/**
 * A change is a newly recorded claim for a date or venue that differs from the
 * value the event already had. A first value for an empty field is not a change.
 */
export function changedFields(result: ObservationResult): EventChange[] {
  if (!result.previous) return [];
  const changes: EventChange[] = [];
  for (const field of CHANGE_FIELDS) {
    const before = result.previous[field];
    const claim = result.claims.find(item => item.field === field);
    if (before && claim && !sameClaimValue(field, before, claim.value)) changes.push({ field, previous: before, current: claim.value, sourceUrl: claim.sourceUrl });
  }
  return changes;
}

/** Fire claim_changed on every dependent project for every change. Dedupe keys make repeats no-ops. */
export function notifyEventChanges(
  workspaceId: string, event: DiscoveredEvent, changes: EventChange[], observedAt: string, options: { excludeProjectId?: string | null } = {},
): FireTriggerResult[] {
  if (!changes.length) return [];
  const results: FireTriggerResult[] = [];
  for (const projectId of dependentProjects(workspaceId, event.id)) {
    if (projectId === options.excludeProjectId) continue;
    for (const change of changes) {
      results.push(applyTrigger(workspaceId, claimChangedTrigger({
        projectId, subject: event.title, subjectId: event.id, field: change.field, previous: change.previous, current: change.current, sourceUrl: change.sourceUrl, observedAt,
      })));
    }
  }
  return results;
}
