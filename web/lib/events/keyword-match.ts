import type { EventFacts } from './event-facts';

// How well an event matches what the client asked for, from words alone: the
// brief's topics and audience and each project's goal, found in the event's
// title, description, topics and organizer. It is a relative ranking that
// explains itself (the matched words), not a prediction of results.

export interface MatchContext {
  topics?: string | null;
  audience?: string | null;
  goals?: string[];
  geography?: string | null;
  from?: string | null;
  to?: string | null;
}

export interface MatchScore {
  score: number;
  matched: string[];
  location: 'match' | 'elsewhere' | 'unknown';
  dates: 'in_window' | 'outside' | 'unknown';
}

const STOP = new Set(['a', 'an', 'and', 'the', 'of', 'for', 'in', 'on', 'at', 'to', 'with', 'by', 'from', 'or', 'our', 'your', 'we', 'who', 'that', 'this', 'their', 'is', 'are',
  'event', 'events', 'sponsor', 'sponsors', 'sponsoring', 'sponsorship', 'host', 'hosting', 'my', 'own', 'find', 'people', 'teams', 'team', 'building', 'build', 'q1', 'q2', 'q3', 'q4',
  'first', 'worldwide', 'alternatives', 'when', 'relevant', 'next', 'new', '1', '2', '3']);
const CITY_LIST = 'san francisco|sf|bay area|new york|nyc|london|austin|berlin|buenos aires|seattle|los angeles|boston|paris';
const CITY_WORDS = new RegExp(`\\b(${CITY_LIST})\\b`, 'gi');
const IS_CITY = new RegExp(`\\b(${CITY_LIST})\\b`, 'i');

const words = (text: string) => text.toLowerCase().replace(CITY_WORDS, ' ').split(/[^a-z0-9+#.]+/).map(item => item.replace(/^\.+|\.+$/g, '')).filter(item => item.length > 1 && !STOP.has(item) && !/^\d{4}$/.test(item));
const stem = (word: string) => word.length > 4 ? word.replace(/(ies)$/, 'y').replace(/(es|s)$/, '') : word;

/** The distinct keywords the client cares about, phrases from comma-separated topics first. */
export function matchKeywords(context: MatchContext): string[] {
  const phrases = (context.topics ?? '').split(/[,;/|]/).map(item => item.trim().toLowerCase()).filter(item => item.includes(' ') && item.length <= 40 && !IS_CITY.test(item));
  const single = words([context.topics, context.audience, ...(context.goals ?? [])].filter(Boolean).join(' '));
  return [...new Set([...phrases, ...single])].slice(0, 16);
}

function contains(haystack: string, keyword: string): boolean {
  const target = keyword.includes(' ') ? keyword : stem(keyword);
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}`, 'i').test(haystack);
}

export function keywordMatch(event: Pick<EventFacts, 'title' | 'description' | 'topics' | 'organizer' | 'city' | 'country' | 'startsOn' | 'endsOn'>, context: MatchContext): MatchScore {
  const keywords = matchKeywords(context);
  const haystack = [event.title, event.description, event.topics.join(' '), event.organizer].filter(Boolean).join(' ').toLowerCase();
  const matched = keywords.filter(keyword => contains(haystack, keyword));
  // Phrases also count their words, so "ai infrastructure" does not double-count "ai" and "infrastructure".
  const distinct = matched.filter(keyword => !matched.some(other => other !== keyword && other.includes(' ') && other.split(' ').includes(keyword)));
  const keywordPart = keywords.length ? Math.min(1, distinct.length / Math.min(keywords.length, 5)) : 0;

  const place = `${event.city ?? ''} ${event.country ?? ''}`.toLowerCase().trim();
  const wanted = (context.geography ?? '').toLowerCase();
  const location: MatchScore['location'] = !place || !wanted ? 'unknown'
    : wanted.split(/[,;]| first| or /).map(item => item.trim()).filter(Boolean).some(item => place.includes(item) || item.includes(place.split(' ')[0])) ? 'match' : 'elsewhere';

  const start = event.startsOn?.slice(0, 10) ?? null;
  const dates: MatchScore['dates'] = !start || (!context.from && !context.to) ? 'unknown'
    : (!context.from || start >= context.from) && (!context.to || start <= context.to) ? 'in_window' : 'outside';

  const score = Math.round(60 * keywordPart + (location === 'match' ? 25 : location === 'unknown' ? 12 : 0) + (dates === 'in_window' ? 15 : dates === 'unknown' ? 7 : 0));
  return { score, matched: distinct, location, dates };
}
