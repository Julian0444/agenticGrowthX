import type { ResearchBrief } from './event-gtm';

export type EventPreferences = Partial<Record<'companyDescription' | 'successMetric' | 'guestCount' | 'formats' | 'existingEvents' | 'partners' | 'atmosphere' | 'accessibility' | 'notes', string>>;
export interface TeamBrief { website: string; goal: string; audience: string; budget: string; city: string; from: string; to: string; preferences: EventPreferences }
/** An empty brief. The planning window comes from upcomingWindow(), so it never starts in the past. */
export const DEFAULT_BRIEF: TeamBrief = { website: '', goal: 'Product adoption', audience: '', budget: '15000', city: 'San Francisco', from: '', to: '', preferences: {} };
/** A new company's planning window: today through the next two months, in local dates. */
export function upcomingWindow(now = new Date()): Pick<TeamBrief, 'from' | 'to'> {
  const day = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const end = new Date(now); end.setDate(end.getDate() + 60);
  return { from: day(now), to: day(end) };
}
/** True when the brief's planning window ended before today (local date). The dates are the user's to change. */
export function windowHasPassed(brief: Pick<TeamBrief, 'to'>, now = new Date()): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(brief.to) && brief.to < upcomingWindow(now).from;
}
export const CITY_CENTERS: Record<string, [number, number]> = { 'San Francisco': [-122.4194, 37.7749], 'New York': [-74.006, 40.7128], London: [-0.1276, 51.5072], Austin: [-97.7431, 30.2672], Berlin: [13.405, 52.52], 'Buenos Aires': [-58.3816, -34.6037] };
export function briefFromSaved(brief: ResearchBrief): TeamBrief {
  return { website: brief.website, goal: brief.objective === 'partnerships' ? 'Partnerships' : brief.objective === 'feedback' ? 'Community' : 'Product adoption', audience: brief.audience, budget: brief.budget, city: Object.keys(CITY_CENTERS).find(city => brief.geography.includes(city)) ?? 'San Francisco', from: brief.from, to: brief.to, preferences: brief.preferences ?? {} };
}
export function validPreferences(value: unknown): boolean {
  return value === undefined || (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 9 && Object.values(value).every(item => typeof item === 'string' && item.length <= 800));
}
