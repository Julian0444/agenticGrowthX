import type { ClaimRecord } from '../../contracts/discovery';
import type { EventCost, EventDetail, ResearchBrief } from '../../contracts/event-gtm';
import type { ProjectBudget } from '../../contracts/project';
import { clamp01, weightedScore, activeWeightFraction } from '../../recommendations/score-utils';

// Deterministic fit scoring for the Qualifier. A dimension without data is
// null, never 0, and the score renormalizes over the dimensions it has (see
// score-utils). Fit is a relative 0-100 ranking signal: it is never ROI, a
// success probability or a forecast. A known cost over budget lowers the score;
// an unknown cost stays unknown and is not guessed.

export const FIT_WEIGHTS = { icp: 0.4, geography: 0.25, dateWindow: 0.2, cost: 0.15 } as const;
export type FitDimension = keyof typeof FIT_WEIGHTS;

export const FIT_DISCLAIMER = 'Fit is a relative 0-100 ranking from audience, location, dates and known cost. It is not ROI or a prediction of results.';

export type CostStatus = 'within_budget' | 'over_budget' | 'unknown';

export interface FitEvent {
  title: string;
  topics: string[];
  category: string | null;
  city: string | null;
  country: string | null;
  modality: string | null;
  startDate: string | null;
  endDate: string | null;
  costs: EventCost[];
}

export interface CostAssessment {
  status: CostStatus;
  /** The lowest published amount for the most relevant cost line, when known. */
  amount: number | null;
  budget: number | null;
  currency: string | null;
  category: string | null;
  detail: string;
}

export interface FitScore {
  score: number;
  /** Share of the weight backed by known data (0-1). Low coverage means a weak signal. */
  coverage: number;
  dimensions: Record<FitDimension, number | null>;
  cost: CostAssessment;
  notes: string[];
  disclaimer: string;
}

const STOP_WORDS = new Set(['and', 'the', 'for', 'with', 'of', 'in', 'on', 'to', 'a', 'an', 'at', 'by', 'or', 'events', 'event', 'leads', 'teams', 'people']);

function tokens(text: string): string[] {
  return [...new Set(text.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}+#]+/gu, ' ').split(' ')
    .map(word => word.replace(/s$/, '')).filter(word => word.length >= 2 && !STOP_WORDS.has(word)))];
}

/** Fraction of the brief's audience and topic terms that the event mentions (title, topics, category). */
export function icpOverlap(brief: Pick<ResearchBrief, 'topics' | 'audience'> | null, event: Pick<FitEvent, 'title' | 'topics' | 'category'>): number | null {
  const wanted = tokens(`${brief?.topics ?? ''} ${brief?.audience ?? ''}`);
  if (!wanted.length) return null;
  const have = tokens([event.title, ...event.topics, event.category ?? ''].join(' '));
  if (!have.length) return null;
  // A word counts when it matches exactly or is part of a longer one ("platform" in "PlatformCon").
  const matches = (word: string) => have.some(term => term === word || (word.length >= 4 && term.length > word.length && term.includes(word)));
  // Topic terms matter more than audience words, but both count; reaching half the terms is a strong match.
  const hits = wanted.filter(matches).length;
  // A bare title is short: no match there means unknown, not a mismatch, and each match is strong evidence.
  if (!event.topics.length && !event.category) return hits ? clamp01(0.5 + hits * 0.25) : null;
  return clamp01(hits / Math.max(1, Math.ceil(wanted.length / 2)));
}

const COUNTRY_ALIASES: Record<string, string> = {
  us: 'us', usa: 'us', 'united states': 'us', 'united states of america': 'us', america: 'us',
  uk: 'gb', gb: 'gb', 'united kingdom': 'gb', 'great britain': 'gb', england: 'gb',
};
const BAY_AREA = new Set(['san francisco', 'oakland', 'berkeley', 'san jose', 'santa clara', 'palo alto', 'mountain view', 'sunnyvale', 'menlo park', 'redwood city', 'south san francisco', 'san mateo', 'cupertino', 'emeryville', 'fremont', 'burlingame']);
const US_HINTS = /\b(ca|ny|tx|wa|ma|il|co|fl|ga|or|california|new york|texas|bay area|sf|nyc)\b/;

function place(value: string | null | undefined): string {
  return (value ?? '').toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ').trim();
}

/**
 * 1 for the same city, 0.6 for the same country, 0.5 for an online event,
 * 0 elsewhere. Null when the brief names no geography or the event has no location.
 */
export function geographyMatch(geography: string | null | undefined, event: Pick<FitEvent, 'city' | 'country' | 'modality'>): number | null {
  const wanted = place(geography);
  if (!wanted || /^(any|anywhere|global|worldwide)$/.test(wanted)) return null;
  if (/online|virtual/.test(place(event.modality)) && !event.city) return 0.5;
  const city = place(event.city).split(',')[0].trim();
  const country = place(event.country);
  if (!city && !country) return null;
  const parts = wanted.split(/[,;/|]| or /).map(part => part.trim()).filter(Boolean);
  if (city && parts.some(part => part.includes(city) || (part.length > 3 && city.includes(part)))) return 1;
  // "San Francisco and nearby cities" or "Bay Area": another Bay Area city is close, not elsewhere.
  if (city && BAY_AREA.has(city) && /bay area|nearby/.test(wanted) && parts.some(part => BAY_AREA.has(part.replace(/ and nearby.*$/, '')) || part.includes('bay area'))) return 0.8;
  const wantedCountries = new Set(parts.map(part => COUNTRY_ALIASES[part] ?? (US_HINTS.test(part) ? 'us' : part)));
  const eventCountry = COUNTRY_ALIASES[country] ?? country;
  if (eventCountry && wantedCountries.has(eventCountry)) return 0.6;
  return 0;
}

const DAY_MS = 86_400_000;
const day = (value: string | null | undefined) => {
  const match = value?.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? Date.parse(`${match[1]}T00:00:00Z`) : null;
};

/** 1 inside the brief's window, 0.5 within 30 days of it, 0 further out. Null without a window or a date. */
export function dateWindowMatch(brief: Pick<ResearchBrief, 'from' | 'to'> | null, event: Pick<FitEvent, 'startDate' | 'endDate'>): number | null {
  const start = day(event.startDate);
  const from = day(brief?.from);
  const to = day(brief?.to);
  if (start === null || (from === null && to === null)) return null;
  const end = day(event.endDate) ?? start;
  if ((from === null || end >= from) && (to === null || start <= to)) return 1;
  const gap = from !== null && end < from ? from - end : to !== null ? start - to : Infinity;
  return gap <= 30 * DAY_MS ? 0.5 : 0;
}

function amount(value: string | null): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(String(value).replace(/[,\s]/g, ''));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** The project budget, else the brief's budget. Null when neither is a number. */
export function budgetFor(project: ProjectBudget | null | undefined, brief: Pick<ResearchBrief, 'budget' | 'currency'> | null): { amount: number | null; currency: string | null } {
  if (project && project.amount !== null) return { amount: project.amount, currency: project.currency };
  const fromBrief = amount(brief?.budget?.replace(/[^0-9.,]/g, '') ?? null);
  return { amount: fromBrief, currency: brief?.currency?.trim().toUpperCase() || project?.currency || null };
}

/**
 * Compare the lowest published sponsorship (or other) cost with the budget.
 * Different currencies are not converted: the cost stays unknown.
 */
export function assessCost(costs: EventCost[], budget: { amount: number | null; currency: string | null }): CostAssessment {
  const priced = costs.map(cost => ({ cost, low: amount(cost.amountMin) ?? amount(cost.amountMax) })).filter(item => item.low !== null);
  const relevant = priced.filter(item => /sponsor|exhibit|booth|partner/i.test(item.cost.category ?? ''));
  const pick = (relevant.length ? relevant : priced).sort((a, b) => a.low! - b.low!)[0];
  const base = { budget: budget.amount, currency: budget.currency };
  if (!pick) return { status: 'unknown', amount: null, category: null, ...base, detail: 'No published cost; it stays unknown.' };
  const currency = pick.cost.currency?.toUpperCase() ?? null;
  if (budget.amount === null) return { status: 'unknown', amount: pick.low, category: pick.cost.category, ...base, currency, detail: 'There is no budget amount to compare the cost with.' };
  if (!currency || !budget.currency || currency !== budget.currency.toUpperCase()) {
    return { status: 'unknown', amount: pick.low, category: pick.cost.category, ...base, detail: `The cost is in ${currency ?? 'an unknown currency'} and the budget in ${budget.currency ?? 'an unknown currency'}; it is not converted.` };
  }
  return pick.low! <= budget.amount
    ? { status: 'within_budget', amount: pick.low, category: pick.cost.category, ...base, detail: `The lowest ${pick.cost.category ?? 'published'} cost (${pick.low} ${currency}) fits the budget of ${budget.amount} ${currency}.` }
    : { status: 'over_budget', amount: pick.low, category: pick.cost.category, ...base, detail: `The lowest ${pick.cost.category ?? 'published'} cost (${pick.low} ${currency}) is over the budget of ${budget.amount} ${currency}.` };
}

/** Score one event against the brief and budget. Pure: same inputs, same score. */
export function scoreFit(input: { event: FitEvent; brief: ResearchBrief | null; budget: ProjectBudget | null }): FitScore {
  const cost = assessCost(input.event.costs, budgetFor(input.budget, input.brief));
  const dimensions: Record<FitDimension, number | null> = {
    icp: icpOverlap(input.brief, input.event),
    geography: geographyMatch(input.brief?.geography, input.event),
    dateWindow: dateWindowMatch(input.brief, input.event),
    // Within budget counts fully; over budget scores zero on this dimension; unknown is left out.
    cost: cost.status === 'within_budget' ? 1 : cost.status === 'over_budget' ? 0 : null,
  };
  const notes: string[] = [];
  if (dimensions.icp === null) notes.push('Audience fit is unknown: the brief has no topics or audience.');
  if (dimensions.geography === null) notes.push('Location fit is unknown.');
  if (dimensions.dateWindow === null) notes.push('Date fit is unknown: the event date or the brief window is missing.');
  notes.push(cost.detail);
  let score = weightedScore(dimensions, FIT_WEIGHTS);
  // Missing audience, location or date data pulls the score toward a neutral 50, so an event that is
  // mostly unknown cannot outrank well-documented ones. Cost is left out: it is rarely published.
  const informative = (Object.keys(FIT_WEIGHTS) as FitDimension[]).filter(key => key !== 'cost');
  const knownShare = informative.reduce((sum, key) => sum + (dimensions[key] === null ? 0 : FIT_WEIGHTS[key]), 0) / informative.reduce((sum, key) => sum + FIT_WEIGHTS[key], 0);
  if (knownShare < 1) {
    score = Math.round(50 + (score - 50) * knownShare);
    notes.push(`Only part of the audience, location and date data is known, so the score is pulled toward 50.`);
  }
  // A known cost over budget also caps the rank, so it cannot stay on a shortlist by other strengths alone.
  if (cost.status === 'over_budget') score = Math.min(score, 55);
  return { score, coverage: Math.round(activeWeightFraction(dimensions, FIT_WEIGHTS) * 100) / 100, dimensions, cost, notes, disclaimer: FIT_DISCLAIMER };
}

/**
 * Sponsor-tier prices Web Scout extracted from an event's own pages ("Gold: USD 10,000")
 * as cost lines. Conflicting claims are left out; each line keeps its source.
 */
export function sponsorTierCosts(claims: ClaimRecord[]): EventCost[] {
  return claims.filter(claim => claim.field === 'sponsorTier' && claim.status !== 'conflicting').flatMap(claim => {
    const match = claim.value.match(/^(.{1,40}?):\s*([A-Z]{3})\s*([\d,]+(?:\.\d+)?)$/);
    if (!match) return [];
    const value = match[3].replace(/,/g, '');
    return [{
      id: claim.id, category: `sponsorship (${match[1].trim()})`, amountMin: value, amountMax: value, currency: match[2], unit: 'package', status: claim.status,
      source: { id: claim.id, url: claim.sourceUrl, title: null, publisher: null, observedAt: claim.observedAt, reuseStatus: null },
    }];
  });
}

export function fitEventFromDetail(detail: EventDetail): FitEvent {
  return {
    title: detail.title, topics: detail.topics, category: detail.category, city: detail.city, country: detail.country, modality: detail.modality,
    startDate: detail.startDate, endDate: detail.endDate, costs: detail.costs,
  };
}

/** Rank scored items: higher fit first, then more known data, then title. */
export function rankByFit<T extends { title: string; fit: FitScore }>(items: T[]): T[] {
  return [...items].sort((a, b) => b.fit.score - a.fit.score || b.fit.coverage - a.fit.coverage || a.title.localeCompare(b.title));
}
