import { htmlToText } from './fetch';

// Deterministic event extraction from one fetched page. No model is involved:
// fields come from schema.org Event JSON-LD (supported), or from <time> tags,
// links and text patterns (pending). Page text is untrusted data, so nothing
// in it is ever followed as an instruction; it can only fill a field when it
// matches a pattern, and that field stays pending until a second source agrees.

export type ExtractionStatus = 'supported' | 'pending';

export interface ExtractedField {
  value: string;
  status: ExtractionStatus;
  /** Where on the page it came from, e.g. "JSON-LD Event.startDate" or a short quote. */
  evidence: string;
}

/** The fixed Web Scout schema (docs/multi-agent-pipeline.md §5). */
export interface EventExtraction {
  sourceUrl: string;
  title: ExtractedField | null;
  startsOn: ExtractedField | null;
  endsOn: ExtractedField | null;
  city: ExtractedField | null;
  country: ExtractedField | null;
  venue: ExtractedField | null;
  organizer: ExtractedField | null;
  /** Audience size is only ever kept with its source quote. */
  audienceSize: ExtractedField | null;
  sponsorTiers: ExtractedField[];
  prospectusUrl: ExtractedField | null;
  contactUrl: ExtractedField | null;
  /** Descriptive details for people reviewing the event; never used to fill the core fields. */
  description: ExtractedField | null;
  imageUrl: ExtractedField | null;
  /** The lowest ticket price stated, e.g. "USD 99", or "Free". */
  price: ExtractedField | null;
  /** "in person", "online" or "hybrid". */
  attendanceMode: ExtractedField | null;
  registrationUrl: ExtractedField | null;
  /** Comma-separated topics the page declares (JSON-LD keywords or the keywords meta tag). */
  topics: ExtractedField | null;
  /** Schema fields the page did not provide. */
  missing: string[];
}

export const EXTRACTION_FIELDS = ['title', 'startsOn', 'endsOn', 'city', 'country', 'venue', 'organizer', 'audienceSize', 'sponsorTiers', 'prospectusUrl', 'contactUrl'] as const;

type Json = Record<string, unknown>;

const clean = (value: unknown, max = 300): string | null => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = htmlToText(String(value)).slice(0, max);
  return text || null;
};

const supported = (value: string | null, evidence: string): ExtractedField | null => value ? { value, status: 'supported', evidence } : null;
const pending = (value: string | null, evidence: string): ExtractedField | null => value ? { value, status: 'pending', evidence: evidence.slice(0, 200) } : null;

function isoDay(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match || Number.isNaN(Date.parse(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`))) return null;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function nameOf(value: unknown): string | null {
  if (Array.isArray(value)) return nameOf(value[0]);
  if (value && typeof value === 'object') return clean((value as Json).name);
  return clean(value);
}

/** Every JSON-LD object on the page, flattening arrays and @graph. */
function jsonLdObjects(html: string): Json[] {
  const objects: Json[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!value || typeof value !== 'object') return;
    objects.push(value as Json);
    if (Array.isArray((value as Json)['@graph'])) visit((value as Json)['@graph']);
  };
  for (const match of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    try { visit(JSON.parse(match[1].trim())); } catch { /* Malformed JSON-LD is ignored, not guessed at. */ }
  }
  return objects;
}

function isEventType(value: unknown): boolean {
  const types = Array.isArray(value) ? value : [value];
  return types.some(type => typeof type === 'string' && /(^|:|\/)([A-Za-z]*Event)$/.test(type));
}

function absoluteHttps(href: string, base: string): string | null {
  try {
    const url = new URL(href, base);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    url.hash = '';
    return url.toString();
  } catch { return null; }
}

function links(html: string, base: string): Array<{ href: string; text: string }> {
  const found: Array<{ href: string; text: string }> = [];
  for (const match of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi)) {
    const href = absoluteHttps(match[1], base);
    if (href) found.push({ href, text: htmlToText(match[2]).slice(0, 120) });
  }
  return found;
}

/** A meta tag's content by property or name, in either attribute order. */
function metaContent(html: string, key: string): string | null {
  const name = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return html.match(new RegExp(`<meta\\b[^>]*(?:property|name)\\s*=\\s*["']${name}["'][^>]*content\\s*=\\s*["']([^"']*)["']`, 'i'))?.[1]
    ?? html.match(new RegExp(`<meta\\b[^>]*content\\s*=\\s*["']([^"']*)["'][^>]*(?:property|name)\\s*=\\s*["']${name}["']`, 'i'))?.[1] ?? null;
}

const PAGE_WORDS = /^(?:become an? |our |the )?(?:sponsors?|sponsorship(?: opportunities)?|partners?|partnerships?|exhibit(?:ors?)?|tickets?|register|registration|home|about|agenda|speakers?|faq)$/i;

/**
 * An event name from a page title such as "Sponsor — Founders Summit | The Top"
 * or "Sponsor Compute 2027 | Daytona": page words and site names are dropped,
 * and the part naming the edition (with a year) is preferred.
 */
export function eventNameFromTitle(title: string | null): string | null {
  if (!title) return null;
  const parts = title.split(/\s+[|•·]\s+|\s+[—–-]\s+/).map(part => part.trim()).filter(Boolean);
  const named = parts.filter(part => !PAGE_WORDS.test(part)).map(part => part.replace(/^(?:become an? |the )?sponsor(?:ship)?(?: opportunities)?(?: at| for)?\s+/i, '').replace(/\s+(?:sponsors?|sponsorship)$/i, '').trim()).filter(Boolean);
  if (!named.length) return title;
  return named.find(part => /\b20\d{2}\b/.test(part)) ?? named[0];
}

const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : value == null ? [] : [value]);
const ATTENDANCE: Array<[RegExp, string]> = [[/mixed/i, 'hybrid'], [/online/i, 'online'], [/offline/i, 'in person']];
const TICKET_PRICE = /\b(?:tickets?|passes?|registration|admission|early[- ]bird)\b[^.$€£\n]{0,40}?(?:from\s+|starting at\s+)?(US\$|\$|€|£)\s?(\d{1,3}(?:,\d{3})*|\d+)(?:\.\d{2})?/i;
const CURRENCY: Record<string, string> = { '$': 'USD', 'US$': 'USD', '€': 'EUR', '£': 'GBP' };

/** Details reviewers need beyond the core schema: description, image, price, format, registration link and topics. */
function eventDetails(html: string, text: string, event: Json | undefined, base: string, pageLinks: Array<{ href: string; text: string }>) {
  const description = (event && supported(clean(event.description, 600), 'JSON-LD Event.description'))
    ?? pending(clean(metaContent(html, 'og:description') ?? metaContent(html, 'description'), 600), 'Page description meta tag');

  const imageSource = event ? asList(event.image).map(item => typeof item === 'string' ? item : (item as Json | null)?.url).find(item => typeof item === 'string') : undefined;
  const imageUrl = (typeof imageSource === 'string' && supported(absoluteHttps(imageSource, base), 'JSON-LD Event.image'))
    || pending(metaContent(html, 'og:image') ? absoluteHttps(metaContent(html, 'og:image')!, base) : null, 'og:image meta tag');

  const offers = event ? asList(event.offers).filter((item): item is Json => !!item && typeof item === 'object') : [];
  const priced = offers.map(offer => ({ amount: Number(String(offer.price ?? offer.lowPrice ?? '').replace(/,/g, '')), currency: clean(offer.priceCurrency, 3) ?? 'USD', url: typeof offer.url === 'string' ? offer.url : null }))
    .filter(offer => Number.isFinite(offer.amount) && offer.amount >= 0).sort((a, b) => a.amount - b.amount);
  const ticketText = text.match(TICKET_PRICE);
  const price = priced.length ? supported(priced[0].amount === 0 ? 'Free' : `${priced[0].currency} ${priced[0].amount.toLocaleString('en-US')}`, 'JSON-LD Event.offers.price')
    : ticketText ? pending(`${CURRENCY[ticketText[1]] ?? 'USD'} ${ticketText[2]}`, `"${ticketText[0].trim()}"`)
    : /\bfree (?:admission|entry|to attend|event)\b/i.test(text) ? pending('Free', `"${text.match(/\bfree (?:admission|entry|to attend|event)\b/i)![0]}"`) : null;

  const mode = typeof event?.eventAttendanceMode === 'string' ? ATTENDANCE.find(([pattern]) => pattern.test(String(event.eventAttendanceMode)))?.[1] ?? null : null;
  const modeText = text.match(/\b(hybrid event|virtual event|online[- ]only|livestream(?:ed)? only|in[- ]person (?:event|only))\b/i);
  const attendanceMode = mode ? supported(mode, 'JSON-LD Event.eventAttendanceMode')
    : modeText ? pending(/hybrid/i.test(modeText[1]) ? 'hybrid' : /in[- ]person/i.test(modeText[1]) ? 'in person' : 'online', `"${modeText[0]}"`) : null;

  const offerUrl = priced.find(offer => offer.url)?.url ?? offers.map(offer => offer.url).find((url): url is string => typeof url === 'string');
  const registerLink = pageLinks.find(link => /\b(register|registration|get (?:your )?tickets?|buy tickets?|rsvp|apply to attend|request (?:an )?invit)/i.test(link.text));
  const registrationUrl = (offerUrl && supported(absoluteHttps(offerUrl, base), 'JSON-LD Event.offers.url'))
    || (registerLink ? pending(registerLink.href, `Link "${registerLink.text}"`) : null);

  const declared = event ? asList(event.keywords).flatMap(item => String(item).split(',')) : [];
  const metaTopics = (metaContent(html, 'keywords') ?? '').split(',');
  const pick = (items: string[]) => [...new Set(items.map(item => htmlToText(item).trim()).filter(item => item.length > 1 && item.length <= 40))].slice(0, 12).join(', ');
  const topics = (declared.length && supported(pick(declared) || null, 'JSON-LD Event.keywords')) || pending(pick(metaTopics) || null, 'keywords meta tag');

  return { description, imageUrl: imageUrl || null, price, attendanceMode, registrationUrl: registrationUrl || null, topics: topics || null };
}

const TIER = /\b(Title|Presenting|Diamond|Platinum|Gold|Silver|Bronze|Startup|Community)\s+(?:sponsor(?:ship)?|tier|package|partner)?\s*[:\-–—]?\s*(?:US\s?)?\$\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(k|K)?\b/g;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
// "May 4, 2027", "June 12-13, 2027", "Sept. 9 2027", optionally followed by a separator and a place: "May 4, 2027 · San Francisco".
const WRITTEN_DATE = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*[-–—]\s*(\d{1,2})(?:st|nd|rd|th)?)?,?\s+(20\d{2})\b(?:\s*[·|•,–—-]\s*([A-Z][A-Za-z.'’-]+(?: [A-Z][A-Za-z.'’-]+){0,3}))?/g;

interface WrittenDate { startsOn: string; endsOn: string | null; place: string | null; quote: string }

/**
 * Dates written in the page text, for pages without JSON-LD or <time> tags.
 * When the title names a year, a date in that year is preferred over others
 * on the page (past editions, footers). Results stay pending until checked.
 */
function writtenDate(text: string, title: string | null): WrittenDate | null {
  const found: WrittenDate[] = [];
  for (const match of text.matchAll(WRITTEN_DATE)) {
    const month = MONTHS.findIndex(name => name.startsWith(match[1].toLowerCase().slice(0, 3))) + 1;
    const day = Number(match[2]);
    const endDay = match[3] ? Number(match[3]) : null;
    if (!month || day < 1 || day > 31 || (endDay !== null && (endDay < day || endDay > 31))) continue;
    const iso = (d: number) => `${match[4]}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    found.push({ startsOn: iso(day), endsOn: endDay ? iso(endDay) : null, place: match[5]?.trim() ?? null, quote: match[0].trim() });
  }
  const year = title?.match(/\b(20\d{2})\b/)?.[1];
  return (year ? found.find(item => item.startsOn.startsWith(year)) : undefined) ?? found[0] ?? null;
}

const AUDIENCE = /\b(\d{1,3}(?:,\d{3})+|\d{2,6})\+?\s+(attendees|participants|developers|engineers|builders|founders|people|guests|delegates)\b/i;

/** Extract the Web Scout schema from one page's HTML. */
export function extractEvent(html: string, sourceUrl: string): EventExtraction {
  const event = jsonLdObjects(html).find(item => isEventType(item['@type']));
  const location = event && (Array.isArray(event.location) ? event.location[0] : event.location) as Json | undefined;
  const address = location && typeof location === 'object' ? location.address as Json | string | undefined : undefined;
  const text = htmlToText(html);

  const title = event
    ? supported(clean(event.name), 'JSON-LD Event.name')
    : pending(eventNameFromTitle(clean(html.match(/<meta\b[^>]*property\s*=\s*["']og:title["'][^>]*content\s*=\s*["']([^"']+)["']/i)?.[1]) ?? clean(html.match(/<title>([\s\S]*?)<\/title>/i)?.[1])), 'Page title');

  const timeTags = [...html.matchAll(/<time\b[^>]*datetime\s*=\s*["']([^"']+)["'][^>]*>/gi)].map(match => isoDay(match[1])).filter((value): value is string => !!value);
  const written = event || timeTags.length ? null : writtenDate(text, title?.value ?? null);
  const startsOn = event ? supported(isoDay(event.startDate), 'JSON-LD Event.startDate')
    : timeTags.length ? pending(timeTags[0], '<time datetime> on the page') : pending(written?.startsOn ?? null, `"${written?.quote ?? ''}"`);
  const endsOn = event ? supported(isoDay(event.endDate), 'JSON-LD Event.endDate')
    : timeTags.length ? pending(timeTags[1] ?? null, 'Second <time datetime> on the page') : pending(written?.endsOn ?? null, `"${written?.quote ?? ''}"`);

  const addressObject = address && typeof address === 'object' ? address : null;
  const city = supported(clean(addressObject?.addressLocality, 120), 'JSON-LD Event.location.address.addressLocality')
    ?? pending(written?.place && !/^(venue|location|tba|tbd|online)\b/i.test(written.place) ? written.place : null, `"${written?.quote ?? ''}"`);
  const country = supported(nameOf(addressObject?.addressCountry), 'JSON-LD Event.location.address.addressCountry');
  const venue = supported(location && typeof location === 'object' ? clean(location.name) : null, 'JSON-LD Event.location.name');
  const organizer = supported(event ? nameOf(event.organizer) : null, 'JSON-LD Event.organizer.name');

  const capacity = event ? clean(event.maximumAttendeeCapacity, 20) : null;
  const audienceMatch = text.match(AUDIENCE);
  const audienceSize = capacity && /^\d+$/.test(capacity)
    ? supported(capacity, 'JSON-LD Event.maximumAttendeeCapacity')
    : pending(audienceMatch ? audienceMatch[1].replace(/,/g, '') : null, audienceMatch ? `"${audienceMatch[0]}"` : '');

  const sponsorTiers: ExtractedField[] = [];
  const seenTiers = new Set<string>();
  for (const match of text.matchAll(TIER)) {
    const amount = Math.round(Number(match[2].replace(/,/g, '')) * (match[3] ? 1000 : 1));
    if (!Number.isFinite(amount) || amount <= 0 || seenTiers.has(match[1].toLowerCase())) continue;
    seenTiers.add(match[1].toLowerCase());
    sponsorTiers.push({ value: `${match[1]}: USD ${amount.toLocaleString('en-US')}`, status: 'pending', evidence: `"${match[0].trim()}"` });
  }

  const pageLinks = links(html, sourceUrl);
  const prospectus = pageLinks.find(link => /prospectus/i.test(`${link.href} ${link.text}`))
    ?? pageLinks.find(link => /sponsor(ship)?[\s-]*(deck|kit|package|pack|brochure)/i.test(`${link.href} ${link.text}`));
  const contact = pageLinks.find(link => /sponsor/i.test(link.text) && /contact|enquir|inquir|become|get in touch/i.test(`${link.href} ${link.text}`))
    ?? pageLinks.find(link => /\bcontact\b/i.test(`${link.href} ${link.text}`));

  const extraction: EventExtraction = {
    sourceUrl, title, startsOn, endsOn, city, country, venue, organizer, audienceSize, sponsorTiers,
    prospectusUrl: prospectus ? { value: prospectus.href, status: 'pending', evidence: `Link "${prospectus.text}"` } : null,
    contactUrl: contact ? { value: contact.href, status: 'pending', evidence: `Link "${contact.text}"` } : null,
    ...eventDetails(html, text, event, sourceUrl, pageLinks),
    missing: [],
  };
  extraction.missing = EXTRACTION_FIELDS.filter(field => field === 'sponsorTiers' ? sponsorTiers.length === 0 : extraction[field] === null);
  return extraction;
}
