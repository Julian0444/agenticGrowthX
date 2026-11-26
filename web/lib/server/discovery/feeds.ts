import { htmlToText } from './fetch';

// iCalendar (VEVENT) and RSS/Atom feed parsing for registry sources whose
// method is ical or rss. Feed items are leads: each still needs its own page.

export interface FeedItem {
  title: string;
  url: string | null;
  startsOn: string | null;
  endsOn: string | null;
  location: string | null;
}

const MAX_ITEMS = 50;

function day(value: string | undefined): string | null {
  const match = value?.match(/(\d{4})-?(\d{2})-?(\d{2})/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

function https(value: string | undefined | null): string | null {
  if (!value) return null;
  try { const url = new URL(value.trim()); return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : null; } catch { return null; }
}

/** Unfold RFC 5545 continuation lines and read VEVENT properties. */
export function parseICal(body: string): FeedItem[] {
  const lines = body.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '').split(/\r?\n/);
  const items: FeedItem[] = [];
  let current: Record<string, string> | null = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { current = {}; continue; }
    if (line === 'END:VEVENT') {
      if (current?.SUMMARY) {
        items.push({
          title: htmlToText(current.SUMMARY.replace(/\\,/g, ',').replace(/\\n/gi, ' ')).slice(0, 300), url: https(current.URL),
          startsOn: day(current.DTSTART), endsOn: day(current.DTEND), location: current.LOCATION ? htmlToText(current.LOCATION.replace(/\\,/g, ',')).slice(0, 300) : null,
        });
      }
      current = null;
      if (items.length >= MAX_ITEMS) break;
      continue;
    }
    if (!current) continue;
    const separator = line.indexOf(':');
    if (separator < 1) continue;
    const name = line.slice(0, separator).split(';')[0].toUpperCase();
    if (!(name in current)) current[name] = line.slice(separator + 1);
  }
  return items;
}

/** RSS <item> or Atom <entry>: title and link. Dates are publication dates, so they are not used as event dates. */
export function parseRss(body: string): FeedItem[] {
  const items: FeedItem[] = [];
  for (const match of body.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/gi)) {
    const block = match[0];
    const title = htmlToText(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/<!\[CDATA\[|\]\]>/g, '') ?? '');
    const link = block.match(/<link\b[^>]*href\s*=\s*["']([^"']+)["']/i)?.[1] ?? block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1];
    if (title) items.push({ title: title.slice(0, 300), url: https(link), startsOn: null, endsOn: null, location: null });
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}

export function parseFeed(body: string, contentType: string): FeedItem[] {
  return /calendar/i.test(contentType) || body.trimStart().startsWith('BEGIN:VCALENDAR') ? parseICal(body) : parseRss(body);
}
