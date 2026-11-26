// Recognize the same event seen on different pages: title + date + city, with
// fuzzy titles. Conservative on purpose: when unsure, keep events separate
// (a wrong merge hides a real event; a missed merge only shows it twice).

export interface EventKey {
  title: string;
  startsOn: string | null;
  city: string | null;
}

/** Dates within this many days may still be one event (sources often disagree). */
export const DATE_WINDOW_DAYS = 14;

const STOPWORDS = new Set(['the', 'a', 'an', 'of', 'and', 'by', 'at', 'in', 'on', 'for', 'to', 'with', 'presented', 'edition', 'annual']);

export function titleTokens(title: string): Set<string> {
  return new Set(title.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').split(' ')
    .filter(token => token && !STOPWORDS.has(token) && !/^(19|20)\d{2}$/.test(token)));
}

/** 0-1: the larger of token overlap (Jaccard) and containment of a short title in a longer one. */
export function titleSimilarity(a: string, b: string): number {
  const left = titleTokens(a); const right = titleTokens(b);
  if (!left.size || !right.size) return 0;
  const shared = [...left].filter(token => right.has(token)).length;
  const jaccard = shared / (left.size + right.size - shared);
  const smaller = Math.min(left.size, right.size);
  const containment = smaller >= 3 ? shared / smaller : 0;
  return Math.max(jaccard, containment >= 0.9 ? containment : 0);
}

/** "San Francisco, CA" and "san francisco" are the same city. */
export function normalizeCity(city: string | null): string | null {
  if (!city) return null;
  const value = city.toLowerCase().split(',')[0].replace(/^city of\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();
  return value || null;
}

export function daysApart(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

/** Is `candidate` very likely the same event as `existing`? */
export function sameEvent(candidate: EventKey, existing: EventKey): boolean {
  const similarity = titleSimilarity(candidate.title, existing.title);
  const leftCity = normalizeCity(candidate.city); const rightCity = normalizeCity(existing.city);
  if (leftCity && rightCity && leftCity !== rightCity) return false;
  const bothDates = Boolean(candidate.startsOn && existing.startsOn);
  if (bothDates && daysApart(candidate.startsOn!, existing.startsOn!) > DATE_WINDOW_DAYS) return false;
  // Missing dates or cities carry less evidence, so the titles must agree more.
  const required = bothDates && leftCity && rightCity ? 0.6 : 0.85;
  return similarity >= required;
}

/** The best match, or null. */
export function findSameEvent<T extends EventKey>(candidate: EventKey, pool: readonly T[]): T | null {
  let best: { item: T; score: number } | null = null;
  for (const item of pool) {
    if (!sameEvent(candidate, item)) continue;
    const score = titleSimilarity(candidate.title, item.title) - (candidate.startsOn && item.startsOn ? daysApart(candidate.startsOn, item.startsOn) / 100 : 0);
    if (!best || score > best.score) best = { item, score };
  }
  return best?.item ?? null;
}
