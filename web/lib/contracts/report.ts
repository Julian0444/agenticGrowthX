// Post-event report contracts: outcome totals, the ratios that are known,
// the Analyst's reading and what the workspace learned. Nothing here is ROI.

export type MetricName = 'registration' | 'attendance' | 'open' | 'click' | 'reply' | 'meeting' | 'cost';
export type MetricSource = 'luma' | 'email' | 'hubspot' | 'approval' | 'manual';

export interface MetricTotals {
  counts: Record<Exclude<MetricName, 'cost'>, number>;
  /** Known spend by currency. Absent currencies mean no recorded cost, not zero. */
  costs: Record<string, number>;
  sources: MetricSource[];
}

export interface Ratio { value: number; currency: string }

export interface ReportMetrics {
  totals: MetricTotals;
  costPerRegistration: Ratio | null;
  costPerMeeting: Ratio | null;
  /** Why a ratio is missing, in plain words. */
  notes: string[];
}

export interface ProjectReport {
  id: string;
  projectId: string;
  summary: string;
  highlights: string[];
  lessons: string[];
  metrics: ReportMetrics;
  createdBy: string;
  createdAt: string;
}

export interface WorkspacePreference {
  id: string;
  statement: string;
  evidence: string;
  sourceProjectId: string | null;
  status: 'active' | 'retired';
  /** A person's review of an Analyst proposal; only approved preferences reach later Leads. */
  review: 'proposed' | 'approved' | 'rejected';
  reviewedBy: string | null;
  createdAt: string;
}
