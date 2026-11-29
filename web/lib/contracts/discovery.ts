// Contracts for live discovery: the source registry, events found on the web,
// and field-level claims with provenance.

/** How a source may be read when it is allowed at all. */
export type SourceMethod = 'api' | 'ical' | 'rss' | 'sitemap' | 'html_allowed' | 'search_only' | 'none';

/**
 * allowed: may be crawled with its method, within its rate limit.
 * verify_only: a public page found through search may be fetched once to verify a fact; no crawling.
 * restricted: needs an owner, partner or licence key the app does not have.
 * blocked: never fetched and never stored (terms forbid it).
 * unavailable: no supported access route exists.
 */
export type SourceStatus = 'allowed' | 'verify_only' | 'restricted' | 'blocked' | 'unavailable';

/** Why a fetch is wanted: crawling discovers events; verifying checks one page found elsewhere. */
export type SourcePurpose = 'crawl' | 'verify';

export interface SourceRecord {
  id: string;
  /** Registrable domain; it also covers subdomains such as help.example.com. */
  domain: string;
  platform: string;
  method: SourceMethod;
  status: SourceStatus;
  tosNote: string;
  /** Where the access rule was read, and when. */
  evidenceUrl: string | null;
  checkedAt: string | null;
  /** Requests per minute when crawling is allowed; 0 when it is not. */
  rateLimitPerMinute: number;
  lastCrawledAt: string | null;
}

export interface SourceAccessDecision {
  allowed: boolean;
  purpose: SourcePurpose;
  host: string | null;
  source: SourceRecord | null;
  reason: string;
}

export type ClaimStatus = 'supported' | 'pending' | 'conflicting';
export type ClaimSubjectType = 'discovered_event';

/** One field value, as one source stated it at one time. */
export interface ClaimRecord {
  id: string;
  subjectType: ClaimSubjectType;
  subjectId: string;
  field: string;
  value: string;
  status: ClaimStatus;
  sourceUrl: string;
  observedAt: string;
  createdAt: string;
}

export interface SaveClaimInput {
  subjectType: ClaimSubjectType;
  subjectId: string;
  field: string;
  value: string;
  status: ClaimStatus;
  sourceUrl: string;
  observedAt: string;
}

export type DiscoveredEventStatus = 'candidate' | 'verified' | 'rejected';

/** An event found on the live web. Field values are only as good as their claims. */
export interface DiscoveredEvent {
  id: string;
  /** Set when the event is the same edition as one in the research catalog. */
  catalogEditionId: string | null;
  title: string;
  startsOn: string | null;
  endsOn: string | null;
  city: string | null;
  country: string | null;
  venue: string | null;
  organizer: string | null;
  /** The event's own page: the canonical URL used to recognize it again. */
  url: string;
  status: DiscoveredEventStatus;
  firstSeenAt: string;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A discovered event as the workspace shows it: its fields, where they came from, and how well sources agree. */
/** The latest value each source gave for the descriptive fields; every value is an unverified claim. */
export interface DiscoveredEventDetails {
  description: string | null;
  imageUrl: string | null;
  price: string | null;
  attendanceMode: string | null;
  registrationUrl: string | null;
  topics: string | null;
  audienceSize: string | null;
  sponsorTiers: string[];
}

export interface DiscoveredEventView extends DiscoveredEvent {
  details: DiscoveredEventDetails;
  /** Every page that stated a field, by host. */
  sources: Array<{ url: string; host: string }>;
  claimCounts: Record<ClaimStatus, number>;
  /** Fields where sources disagree. */
  conflictingFields: string[];
}

export interface UpsertDiscoveredEventInput {
  url: string;
  title: string;
  startsOn?: string | null;
  endsOn?: string | null;
  city?: string | null;
  country?: string | null;
  venue?: string | null;
  organizer?: string | null;
  catalogEditionId?: string | null;
  /** When this observation was made. */
  observedAt: string;
}
