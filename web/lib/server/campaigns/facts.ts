import { database as db } from '@growthx/storage';
import type { EventDraftFields } from '../../contracts/agent-workspace';

// What campaign copy may state about an event. A date or venue is confirmed
// only when it appears in a draft version the user saved; anything the team
// proposed (proposedDetails, an agent-written date) is unconfirmed and may not
// be promoted. The calendar is built from the confirmed date by code.

export const CAMPAIGN_CHANNELS = ['email', 'linkedin', 'x', 'community', 'partner_kit'] as const;
export type CampaignChannel = typeof CAMPAIGN_CHANNELS[number];

export interface ConfirmedFacts {
  opportunityId: string;
  draftVersion: number;
  title: string;
  /** YYYY-MM-DD, only when the user saved it. */
  date: string | null;
  location: string | null;
  /** HH:MM local time, only when a user-saved date includes it (for example 2026-11-20T18:30). */
  startTime: string | null;
  /** IANA time zone, only when the user saved it. */
  timezone: string | null;
  description: string;
  coverImageUrl: string | null;
  /** Proposed values that copy must not state as fact. */
  unconfirmed: { dates: string[]; venues: string[] };
}

function isoDay(value: string | undefined | null): string | null {
  const match = value?.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const parsed = new Date(`${match[0].slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? null : match[0].slice(0, 10);
}

function validZone(zone: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
}

/** The event's facts from its drafts. Null when the opportunity has no draft. */
export function confirmedFacts(workspaceId: string, opportunityId: string): ConfirmedFacts | null {
  const versions = (db().prepare('SELECT version, fields_json, updated_by FROM drafts WHERE workspace_id = ? AND opportunity_id = ? ORDER BY version').all(workspaceId, opportunityId) as Array<{ version: number; fields_json: string; updated_by: string }>)
    .map(record => ({ version: Number(record.version), fields: JSON.parse(String(record.fields_json)) as EventDraftFields, by: String(record.updated_by) }));
  const latest = versions.at(-1);
  if (!latest) return null;
  const byUser = versions.filter(item => item.by === 'user');
  const date = isoDay(latest.fields.date);
  const confirmedDate = date && byUser.some(item => isoDay(item.fields.date) === date) ? date : null;
  const location = latest.fields.location?.trim() || null;
  const confirmedLocation = location && byUser.some(item => item.fields.location?.trim() === location) ? location : null;
  const time = latest.fields.date?.trim().match(/^\d{4}-\d{2}-\d{2}[T ](\d{2}:\d{2})/)?.[1] ?? null;
  const startTime = confirmedDate && time && byUser.some(item => item.fields.date?.trim() === latest.fields.date?.trim()) ? time : null;
  const zone = latest.fields.timezone?.trim() || null;
  const timezone = zone && validZone(zone) && byUser.some(item => item.fields.timezone?.trim() === zone) ? zone : null;
  const unconfirmedDates = [date && !confirmedDate ? date : null, latest.fields.proposedDetails?.date ?? null].filter((item): item is string => Boolean(item && item.trim()));
  const unconfirmedVenues = [location && !confirmedLocation ? location : null, latest.fields.proposedDetails?.venue ?? null, latest.fields.experience?.venue ?? null]
    .filter((item): item is string => Boolean(item && item.trim().length >= 4 && item.trim() !== confirmedLocation));
  return {
    opportunityId, draftVersion: latest.version, title: latest.fields.title, date: confirmedDate, location: confirmedLocation, startTime, timezone,
    description: latest.fields.description ?? '', coverImageUrl: latest.fields.coverImageUrl ?? null, unconfirmed: { dates: [...new Set(unconfirmedDates)], venues: [...new Set(unconfirmedVenues)] },
  };
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

const SLOTS: Record<string, { label: string; offsetDays: number }> = {
  partner_kit: { label: 'Partner kit', offsetDays: -35 },
  announce: { label: 'Announcement', offsetDays: -28 },
  reminder: { label: 'Reminder', offsetDays: -14 },
  last_call: { label: 'Last call', offsetDays: -3 },
  day_of: { label: 'Day of', offsetDays: 0 },
  thank_you: { label: 'Thank you', offsetDays: 1 },
};
const PLAN: Record<CampaignChannel, string[]> = {
  email: ['announce', 'reminder', 'last_call', 'thank_you'],
  linkedin: ['announce', 'reminder', 'day_of', 'thank_you'],
  x: ['announce', 'last_call', 'day_of'],
  community: ['announce', 'reminder'],
  partner_kit: ['partner_kit'],
};
/** Posts go out at 16:00 UTC (morning in the Americas, afternoon in Europe) unless scheduled otherwise. */
const SEND_HOUR_UTC = 16;

export interface CalendarSlot {
  key: string;
  channel: CampaignChannel;
  purpose: string;
  label: string;
  scheduledFor: string;
}

/** Dated slots for each channel, relative to the confirmed event date. Slots already in the past are left out. */
export function buildCalendar(eventDate: string, channels: CampaignChannel[], now: Date): { slots: CalendarSlot[]; skipped: string[] } {
  const day = isoDay(eventDate);
  if (!day) throw new TypeError('The calendar needs a confirmed event date.');
  const event = Date.parse(`${day}T00:00:00Z`);
  const slots: CalendarSlot[] = [];
  const skipped: string[] = [];
  for (const channel of [...new Set(channels)]) {
    for (const purpose of PLAN[channel]) {
      const slot = SLOTS[purpose];
      const at = new Date(event + slot.offsetDays * 86_400_000 + SEND_HOUR_UTC * 3_600_000);
      const key = `${channel}:${purpose}`;
      if (at.getTime() <= now.getTime()) { skipped.push(key); continue; }
      slots.push({ key, channel, purpose, label: `${slot.label} · ${channel === 'x' ? 'X' : channel === 'partner_kit' ? 'partners' : channel}`, scheduledFor: at.toISOString() });
    }
  }
  slots.sort((a, b) => a.scheduledFor.localeCompare(b.scheduledFor) || a.key.localeCompare(b.key));
  return { slots, skipped };
}

// ---------------------------------------------------------------------------
// Copy checks
// ---------------------------------------------------------------------------

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const DATE_PATTERNS = [
  new RegExp(`\\b(\\d{4})-(\\d{2})-(\\d{2})\\b`, 'g'),
  new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, 'gi'),
  new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}(?:,?\\s+(\\d{4}))?\\b`, 'gi'),
  /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g,
];

/** Every calendar date the text mentions, as { month, day, year? }. */
export function datesInText(text: string): Array<{ month: number; day: number; year: number | null; quote: string }> {
  const found: Array<{ month: number; day: number; year: number | null; quote: string }> = [];
  for (const [index, pattern] of DATE_PATTERNS.entries()) {
    for (const match of text.matchAll(pattern)) {
      let month: number; let day: number; let year: number | null;
      if (index === 0) { year = Number(match[1]); month = Number(match[2]); day = Number(match[3]); }
      else if (index === 1) { month = MONTHS.indexOf(match[1].slice(0, 3).toLowerCase()) + 1; day = Number(match[2]); year = match[3] ? Number(match[3]) : null; }
      else if (index === 2) { day = Number(match[1]); month = MONTHS.indexOf(match[2].slice(0, 3).toLowerCase()) + 1; year = match[3] ? Number(match[3]) : null; }
      else { month = Number(match[1]); day = Number(match[2]); year = match[3] ? Number(match[3].length === 2 ? `20${match[3]}` : match[3]) : null; }
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) found.push({ month, day, year, quote: match[0] });
    }
  }
  return found;
}

/**
 * Problems with campaign copy: a date other than the confirmed event date
 * (or any date when none is confirmed), or a proposed venue stated as fact.
 */
export function copyProblems(text: string, facts: ConfirmedFacts): string[] {
  const problems: string[] = [];
  const confirmed = facts.date ? { year: Number(facts.date.slice(0, 4)), month: Number(facts.date.slice(5, 7)), day: Number(facts.date.slice(8, 10)) } : null;
  for (const mention of datesInText(text)) {
    const matches = confirmed && mention.month === confirmed.month && mention.day === confirmed.day && (mention.year === null || mention.year === confirmed.year);
    if (!matches) problems.push(`"${mention.quote}" is not the confirmed event date${facts.date ? ` (${facts.date})` : ' (no date is confirmed yet)'}.`);
  }
  const lower = text.toLowerCase();
  for (const venue of facts.unconfirmed.venues) {
    if (lower.includes(venue.toLowerCase().trim())) problems.push(`"${venue}" is a proposed venue, not a confirmed one.`);
  }
  return [...new Set(problems)];
}
