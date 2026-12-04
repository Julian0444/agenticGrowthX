import { database as db, transaction as withTransaction } from '@growthx/storage';
import type { ResearchBrief } from '../../contracts/event-gtm';
import type { DiscoveredEvent } from '../../contracts/discovery';
import type { Project } from '../../contracts/project';
import type { FireTriggerResult } from '../../contracts/trigger';
import { fireTrigger, listProjects, readProjectState } from '../workspace/repository';
import { changedFields, notifyEventChanges } from './changes';
import { extractEvent } from './extract';
import { safeFetchPage, UnsafeFetchError, type Resolver } from './fetch';
import { SourceRefused } from './sources';
import { listDiscoveredEvents, recordObservation } from './store';
import type { ExecuteOutcome } from '../../contracts/approval';
import { expireApprovals } from '../approvals/store';
import { providersFor } from '../executor/api';
import { executeDueApprovals, type ExecutorProviders } from '../executor/executor';
import { connectorsFromEnv, type MetricConnectors } from '../analytics/connectors';
import { ingestWorkspaceMetrics } from '../analytics/ingest';

// Scheduled discovery and freshness. Two kinds of work come due:
//  - a discovery sweep per active project whose stage allows Web Scout: a
//    Web Scout task with search queries built from the brief's audience,
//    topics, geography and dates;
//  - a freshness check per discovered event, more often as the event nears.
//    Re-verification is deterministic code (fetch, extract, record), not a
//    model call. A changed date or venue wakes the Lead on dependent projects.
// Every function takes its clock, so tests use fake time.

const DAY_MS = 86_400_000;
export const SWEEP_INTERVAL_DAYS = 7;
export const MAX_CHECKS_PER_RUN = 10;
const MAX_QUERY_LENGTH = 120;

export interface ScheduleOptions {
  now?: () => Date;
  fetcher?: typeof fetch;
  resolve?: Resolver;
  /** Freshness checks per call; the rest wait for the next tick. */
  maxChecks?: number;
  /** Providers for due approved actions; defaults to the workspace's configured ones. */
  providers?: ExecutorProviders;
  /** Read-only outcome connectors (Luma guests, HubSpot); defaults to the configured ones. */
  connectors?: MetricConnectors;
}

export type FreshnessOutcome = 'verified' | 'changed' | 'no_event' | 'refused' | 'failed';

export interface FreshnessCheck {
  eventId: string;
  outcome: FreshnessOutcome;
  detail: string | null;
  checkedAt: string;
  triggers: FireTriggerResult[];
}

export interface ScheduleResult {
  sweeps: FireTriggerResult[];
  checks: FreshnessCheck[];
  /** Approved actions that came due and ran (or were refused) in this tick. */
  executions: Array<{ approvalId: string; result: ExecuteOutcome }>;
  /** New metric rows ingested in this tick. */
  metricsAdded: number;
  /** When the next sweep, check or scheduled action is due; null when nothing is scheduled. */
  nextDueAt: string | null;
}

// ---------------------------------------------------------------------------
// Freshness intervals
// ---------------------------------------------------------------------------

function day(date: Date): string { return date.toISOString().slice(0, 10); }

/**
 * Days between checks: weekly, every 3 days within 30 days of the start, and
 * daily within 7 days (or while it runs). Null once the event is over. An
 * event without a known start date is checked weekly.
 */
export function freshnessIntervalDays(event: Pick<DiscoveredEvent, 'startsOn' | 'endsOn'>, now: Date): number | null {
  const today = day(now);
  const last = event.endsOn ?? event.startsOn;
  if (last && last < today) return null;
  if (!event.startsOn) return 7;
  const daysAway = Math.round((Date.parse(`${event.startsOn}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS);
  if (daysAway <= 7) return 1;
  if (daysAway <= 30) return 3;
  return 7;
}

interface LastCheck { checkedAt: string; outcome: FreshnessOutcome }

function lastCheck(workspaceId: string, eventId: string): LastCheck | null {
  const record = db().prepare('SELECT checked_at, outcome FROM freshness_checks WHERE workspace_id = ? AND discovered_event_id = ?').get(workspaceId, eventId) as Record<string, unknown> | undefined;
  return record ? { checkedAt: String(record.checked_at), outcome: record.outcome as FreshnessOutcome } : null;
}

/** When the event should next be re-verified, or null when it no longer needs it. A failed fetch is retried within a day. */
export function nextCheckAt(event: DiscoveredEvent, check: LastCheck | null, now: Date): Date | null {
  const interval = freshnessIntervalDays(event, now);
  if (interval === null) return null;
  const times = [event.firstSeenAt, event.lastVerifiedAt, check?.checkedAt].filter((value): value is string => Boolean(value)).map(value => Date.parse(value));
  const base = Math.max(...times);
  const days = check?.outcome === 'failed' ? Math.min(interval, 1) : interval;
  return new Date(base + days * DAY_MS);
}

function recordCheck(workspaceId: string, eventId: string, checkedAt: string, outcome: FreshnessOutcome, detail: string | null): void {
  db().prepare(`INSERT INTO freshness_checks(discovered_event_id, workspace_id, checked_at, outcome, detail) VALUES(?, ?, ?, ?, ?)
    ON CONFLICT(discovered_event_id) DO UPDATE SET checked_at = excluded.checked_at, outcome = excluded.outcome, detail = excluded.detail`)
    .run(eventId, workspaceId, checkedAt, outcome, detail?.slice(0, 500) ?? null);
}

/** Events whose next check is due now, soonest first. */
export function dueFreshnessChecks(workspaceId: string, now: Date): DiscoveredEvent[] {
  return listDiscoveredEvents(workspaceId)
    .map(event => ({ event, due: nextCheckAt(event, lastCheck(workspaceId, event.id), now) }))
    .filter((item): item is { event: DiscoveredEvent; due: Date } => item.due !== null && item.due.getTime() <= now.getTime())
    .sort((a, b) => a.due.getTime() - b.due.getTime())
    .map(item => item.event);
}

/**
 * Fetch the event's own page again, extract it and record the observation.
 * The page is untrusted data: only extracted fields are saved, as claims.
 */
export async function reverifyEvent(workspaceId: string, event: DiscoveredEvent, options: ScheduleOptions = {}): Promise<FreshnessCheck> {
  const clock = options.now ?? (() => new Date());
  const checkedAt = clock().toISOString();
  const finish = (outcome: FreshnessOutcome, detail: string | null, triggers: FireTriggerResult[] = []): FreshnessCheck => {
    if (outcome !== 'verified' && outcome !== 'changed') withTransaction(() => recordCheck(workspaceId, event.id, checkedAt, outcome, detail));
    return { eventId: event.id, outcome, detail, checkedAt, triggers };
  };
  let body: string;
  try {
    const page = await safeFetchPage(event.url, { purpose: 'verify', fetcher: options.fetcher, resolve: options.resolve, now: clock, keepBody: true });
    body = page.body ?? page.text;
  } catch (error) {
    if (error instanceof SourceRefused) return finish('refused', error.message);
    return finish('failed', error instanceof UnsafeFetchError || error instanceof Error ? error.message : 'The page could not be fetched.');
  }
  const extraction = extractEvent(body, event.url);
  if (!extraction.title) return finish('no_event', 'The page no longer describes an event.');
  try {
    return withTransaction(() => {
      const result = recordObservation(workspaceId, { extraction, observedAt: checkedAt, catalogEditionId: null, similarEventId: null });
      const changes = changedFields(result);
      const triggers = notifyEventChanges(workspaceId, result.event, changes, checkedAt);
      const outcome: FreshnessOutcome = changes.length ? 'changed' : 'verified';
      const detail = changes.length ? `Changed: ${changes.map(change => `${change.field} ${change.previous} → ${change.current}`).join('; ')}. Not yet confirmed.` : null;
      recordCheck(workspaceId, event.id, checkedAt, outcome, detail);
      return { eventId: event.id, outcome, detail, checkedAt, triggers };
    });
  } catch (error) {
    return finish('failed', error instanceof Error ? error.message : 'The observation could not be recorded.');
  }
}

// ---------------------------------------------------------------------------
// Discovery sweeps
// ---------------------------------------------------------------------------

function clean(value: string | undefined | null, max = 80): string {
  return (value ?? '').replace(/["'`<>{}\[\]\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

function years(brief: ResearchBrief | null, now: Date): string {
  const found = [brief?.from, brief?.to].map(value => value?.match(/\b(20\d{2})\b/)?.[1]).filter((value): value is string => Boolean(value));
  const unique = [...new Set(found.length ? found : [String(now.getUTCFullYear())])];
  return unique.join(' ');
}

/** Up to three web search queries from the brief's ICP (topics, audience, geography) and dates. */
export function buildDiscoveryQueries(brief: ResearchBrief | null, project: Pick<Project, 'goal' | 'playbookId'>, now: Date): string[] {
  const topics = clean(brief?.topics?.split(/[,;/|]/).map(part => part.trim()).filter(Boolean).slice(0, 2).join(' '), 60) || clean(project.goal, 60);
  const audience = clean(brief?.audience, 50);
  // "San Francisco first; worldwide alternatives when relevant" searches for San Francisco, not a cut-off phrase.
  const geography = clean(brief?.geography?.split(/[;(]|\bfirst\b|\bor\b/i)[0], 40);
  const when = years(brief, now);
  const hosting = project.playbookId.startsWith('host');
  const candidates = hosting
    ? [`${topics} meetup ${geography} ${when}`, `${audience} events ${geography} ${when}`, `${topics} community events ${geography} ${when}`,
      `${topics} workshop ${geography} ${when}`, `${topics} hackathon ${geography} ${when}`, `${audience} networking ${geography} ${when}`]
    : [`${topics} conference ${geography} ${when} sponsorship prospectus`, `${topics} summit ${geography} ${when} sponsors`, `${audience} events ${geography} ${when}`,
      `${topics} conference ${geography} ${when}`, `${audience} summit ${when} call for sponsors`, `${topics} ${geography} ${when} become a sponsor`];
  const queries: string[] = [];
  for (const candidate of candidates) {
    const query = candidate.replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_LENGTH);
    if (query.length >= 8 && !queries.includes(query) && query.replace(/\b20\d{2}\b/g, '').replace(/\b(events?|meetup|conference|summit|sponsors?|sponsorship|prospectus|community)\b/g, '').trim()) queries.push(query);
  }
  return queries;
}

function lastSweepAt(workspaceId: string, projectId: string): string | null {
  const records = db().prepare(`SELECT payload_json FROM triggers WHERE workspace_id = ? AND project_id = ? AND kind = 'schedule' AND dedupe_key LIKE 'discovery_sweep:%'`).all(workspaceId, projectId) as Array<{ payload_json: string }>;
  const times = records.map(record => { try { return String((JSON.parse(String(record.payload_json)) as { dueAt?: string }).dueAt ?? ''); } catch { return ''; } }).filter(value => !Number.isNaN(Date.parse(value)));
  return times.length ? times.sort().at(-1)! : null;
}

interface SweepCandidate { project: Project; brief: ResearchBrief; queries: string[]; dueAt: Date }

/** Active projects whose stage allows Web Scout, with a brief to build queries from, and when their next sweep is due. */
function sweepCandidates(workspaceId: string, now: Date): SweepCandidate[] {
  const candidates: SweepCandidate[] = [];
  for (const project of listProjects(workspaceId)) {
    if (project.status !== 'active') continue;
    const state = readProjectState(workspaceId, project.id);
    const stage = state.playbook.stages.find(item => item.id === project.stage);
    if (!stage?.allowedRoles.includes('web_scout') || !state.brief) continue;
    const queries = buildDiscoveryQueries(state.brief, project, now);
    if (!queries.length) continue;
    // A project with no sweep yet is due at once; later sweeps follow the interval.
    const last = lastSweepAt(workspaceId, project.id);
    const base = last ?? new Date(Date.parse(project.createdAt) - SWEEP_INTERVAL_DAYS * DAY_MS).toISOString();
    candidates.push({ project, brief: state.brief, queries, dueAt: new Date(Date.parse(base) + SWEEP_INTERVAL_DAYS * DAY_MS) });
  }
  return candidates;
}

function queueSweep(workspaceId: string, { project, brief, queries }: SweepCandidate, now: Date, dedupeKey: string): FireTriggerResult {
  const window = brief.from || brief.to ? ` between ${clean(brief.from, 20) || 'now'} and ${clean(brief.to, 20) || 'later'}` : '';
  return fireTrigger(workspaceId, {
    kind: 'schedule', projectId: project.id, role: 'web_scout',
    payload: { scheduleId: 'discovery_sweep', dueAt: now.toISOString(), queries },
    dedupeKey,
    objective: `Scheduled discovery sweep for the project "${clean(project.goal, 300)}". Search the live web with these queries: ${queries.map((query, index) => `${index + 1}) ${query}`).join(' ')}. Results are leads, not facts: fetch, extract and stage only real upcoming events${window}, skip events already found, and report what still needs verification.`,
    message: 'A scheduled discovery sweep queued Web Scout to look for new events.',
  });
}

/** Queue a Web Scout sweep for every project that is due. The same project and day fire once. */
export function runDueSweeps(workspaceId: string, now: Date): FireTriggerResult[] {
  return sweepCandidates(workspaceId, now).filter(item => item.dueAt.getTime() <= now.getTime())
    .map(item => queueSweep(workspaceId, item, now, `discovery_sweep:${item.project.id}:${day(now)}`));
}

/** Queue a sweep for one project now, regardless of the interval (for a user or demo request). */
export function sweepProjectNow(workspaceId: string, projectId: string, now: Date): FireTriggerResult | null {
  const candidate = sweepCandidates(workspaceId, now).find(item => item.project.id === projectId);
  return candidate ? queueSweep(workspaceId, candidate, now, `discovery_sweep:${projectId}:now:${now.toISOString()}`) : null;
}

// ---------------------------------------------------------------------------
// One scheduler tick
// ---------------------------------------------------------------------------

/** When the next sweep or freshness check is due in this workspace. */
export function nextDueAt(workspaceId: string, now: Date): string | null {
  const times = sweepCandidates(workspaceId, now).map(item => item.dueAt.getTime());
  for (const event of listDiscoveredEvents(workspaceId)) {
    const due = nextCheckAt(event, lastCheck(workspaceId, event.id), now);
    if (due) times.push(due.getTime());
  }
  const scheduled = db().prepare(`SELECT MIN(a.scheduled_for) AS next FROM approval_requests a LEFT JOIN executions e ON e.approval_id = a.id
    WHERE a.workspace_id = ? AND a.status = 'approved' AND e.id IS NULL AND a.scheduled_for IS NOT NULL`).get(workspaceId) as { next: string | null } | undefined;
  if (scheduled?.next) times.push(Date.parse(scheduled.next));
  return times.length ? new Date(Math.max(now.getTime(), Math.min(...times))).toISOString() : null;
}

/** Run everything due in one workspace: sweeps first, then up to maxChecks freshness checks. */
export async function runDueSchedules(workspaceId: string, options: ScheduleOptions = {}): Promise<ScheduleResult> {
  const clock = options.now ?? (() => new Date());
  const sweeps = runDueSweeps(workspaceId, clock());
  const checks: FreshnessCheck[] = [];
  for (const event of dueFreshnessChecks(workspaceId, clock()).slice(0, options.maxChecks ?? MAX_CHECKS_PER_RUN)) {
    checks.push(await reverifyEvent(workspaceId, event, options));
  }
  // Approved, due actions run once each; pending ones past their expiry are expired.
  expireApprovals(workspaceId, clock());
  const executions = await executeDueApprovals(workspaceId, { providers: options.providers ?? providersFor(workspaceId), now: clock });
  const metrics = await ingestWorkspaceMetrics(workspaceId, options.connectors ?? connectorsFromEnv(), clock());
  return { sweeps, checks, executions, metricsAdded: metrics.added, nextDueAt: nextDueAt(workspaceId, clock()) };
}

/** Every workspace in this database (the local worker; a Durable Object holds one). */
export async function runAllDueSchedules(options: ScheduleOptions = {}): Promise<Array<{ workspaceId: string; result?: ScheduleResult; error?: string }>> {
  const workspaces = (db().prepare('SELECT id FROM workspaces ORDER BY created_at, id').all() as Array<{ id: string }>).map(record => String(record.id));
  const results: Array<{ workspaceId: string; result?: ScheduleResult; error?: string }> = [];
  for (const workspaceId of workspaces) {
    try { results.push({ workspaceId, result: await runDueSchedules(workspaceId, options) }); }
    catch (error) { results.push({ workspaceId, error: error instanceof Error ? error.message : 'The schedule could not run.' }); }
  }
  return results;
}
