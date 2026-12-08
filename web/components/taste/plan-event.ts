/** What the map and the event covers need to draw one event of a plan. */
export type PlanEvent = {
  id: string; kind: 'host' | 'sponsor'; region: 'sf' | 'world';
  /** 'web' marks an event Web Scout found: unverified, placed at its city only. */
  source?: 'web';
  title: string; shortTitle: string; reason: string;
  coordinates: [number, number]; locationNote: string;
  image: string; imagePosition?: string; color: string;
};
export type EventVisual = Pick<PlanEvent, 'image' | 'color'>;

/** Stand-in cover and pin color for an event that has no image of its own. */
export const FALLBACK_VISUAL: Record<PlanEvent['kind'], EventVisual> = {
  host: { image: 'https://i.shgcdn.com/e40fa3c6-9983-4999-914a-2044933e825a/-/format/auto/-/preview/1200x1200/-/quality/lighter/', color: '#ef644b' },
  sponsor: { image: 'https://ai.engineer/code/2026/venue-before.jpg', color: '#4777d6' },
};
