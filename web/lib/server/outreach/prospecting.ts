import type { ConsentBasis, ContactKind } from '../../contracts/outreach';
import type { EnrichedContact } from './enrichment-client';

// Finding who to contact, deterministically. Role inboxes an organization
// publishes on its own pages (sponsors@, partnerships@) rank first; named
// people on official pages next; addresses from an enrichment provider with no
// page behind them rank last and cannot be saved, because every contact needs
// a source URL.

/** Local parts that are shared inboxes for this kind of outreach, best first. */
const ROLE_LOCALS = ['sponsors', 'sponsor', 'sponsorship', 'sponsorships', 'partnerships', 'partners', 'partner', 'exhibit', 'exhibitors', 'events', 'event', 'hello', 'info', 'contact', 'team', 'marketing', 'press', 'media',
  // Other shared inboxes organizers publish; listed after the sponsorship ones so those still rank first.
  'sales', 'organizers', 'organizer', 'organisers', 'secretary', 'office', 'inquiries', 'enquiries', 'inquiry', 'community', 'support', 'help', 'hi', 'admin', 'general', 'business', 'bizdev', 'bd', 'conference', 'speakers', 'registration', 'contactus', 'events-team'];
/** Never outreach targets. */
const SKIP_LOCALS = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|abuse|privacy|legal|security|billing|support|unsubscribe|webmaster|admin|root)$/;
const EMAIL_IN_TEXT = /[a-z0-9._%+-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;
const ASSET = /\.(png|jpe?g|gif|svg|webp|css|js)$/i;

export interface ContactCandidate {
  address: string;
  kind: ContactKind;
  /** The page the address was read from; null for provider guesses. */
  sourceUrl: string | null;
  /** The address's domain matches the page's site. */
  officialDomain: boolean;
  via: 'page' | 'enrichment';
  name: string | null;
  roleTitle: string | null;
  rank: number;
  reason: string;
  /** Saveable only with a source page. */
  saveable: boolean;
  suggestedConsent: ConsentBasis | null;
}

export function registrable(host: string): string {
  const labels = host.toLowerCase().replace(/^www\./, '').split('.');
  return labels.slice(-2).join('.');
}

export function isRoleInbox(address: string): boolean {
  const local = address.split('@')[0].toLowerCase().replace(/[._-]?\d+$/, '');
  return ROLE_LOCALS.includes(local) || ROLE_LOCALS.some(role => local === `${role}-team` || local === `${role}team`)
    // "sponsorships2027" or "event-partners": clearly a shared sponsorship inbox, not a person.
    || /sponsor|partnership|exhibit/.test(local);
}

function candidate(address: string, input: { sourceUrl: string | null; via: ContactCandidate['via']; name?: string | null; roleTitle?: string | null; pageHost?: string | null }): ContactCandidate {
  const lower = address.toLowerCase();
  const domain = lower.split('@')[1] ?? '';
  const officialDomain = Boolean(input.pageHost) && registrable(domain) === registrable(input.pageHost!);
  const kind: ContactKind = isRoleInbox(lower) ? 'role_inbox' : 'person';
  const saveable = input.via === 'page' && input.sourceUrl !== null;
  let rank: number;
  let reason: string;
  if (!saveable) { rank = 10; reason = 'Provider guess with no page behind it: it cannot be saved without a source.'; }
  else if (kind === 'role_inbox' && officialDomain) { rank = 100 - Math.max(0, ROLE_LOCALS.indexOf(lower.split('@')[0])); reason = 'Role inbox published on the organization’s own site.'; }
  else if (kind === 'role_inbox') { rank = 70; reason = 'Role inbox on the page, but on a different domain than the site.'; }
  else if (officialDomain) { rank = 55; reason = 'A named address on the organization’s own site; prefer a role inbox when there is one.'; }
  else { rank = 35; reason = 'A personal address on a third-party page.'; }
  // Published shared inboxes are published for contact; a named person is at most a legitimate-interest contact.
  const suggestedConsent: ConsentBasis | null = !saveable ? null : kind === 'role_inbox' && officialDomain ? 'published_for_contact' : 'legitimate_interest';
  return { address: lower, kind, sourceUrl: input.sourceUrl, officialDomain, via: input.via, name: input.name ?? null, roleTitle: input.roleTitle ?? null, rank, reason, saveable, suggestedConsent };
}

/** Email addresses on a page (mailto links and text), ranked. Page content is untrusted: only addresses are read. */
export function contactsFromPage(html: string, pageUrl: string): ContactCandidate[] {
  const host = new URL(pageUrl).hostname;
  // Hidden markup (comments, scripts, styles) is not what the organization publishes.
  const visible = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, ' ');
  const decoded = visible.replace(/&#64;|&#x40;|\s*\[at\]\s*|\s*\(at\)\s*/gi, '@').replace(/&#46;|\s*\[dot\]\s*|\s*\(dot\)\s*/gi, '.');
  const found = new Set<string>();
  for (const match of decoded.matchAll(/mailto:([^"'?\s>]+)/gi)) found.add(decodeURIComponent(match[1]).toLowerCase());
  for (const match of decoded.matchAll(EMAIL_IN_TEXT)) found.add(match[0].toLowerCase());
  return rankContactCandidates([...found]
    .filter(address => !ASSET.test(address) && !SKIP_LOCALS.test(address.split('@')[0]) && address.length <= 254)
    .slice(0, 25)
    .map(address => candidate(address, { sourceUrl: pageUrl, via: 'page', pageHost: host })));
}

/** Contacts an enrichment provider suggests. With a source page they count as found there; otherwise they are guesses. */
export function contactsFromEnrichment(items: EnrichedContact[], organizationDomain: string | null): ContactCandidate[] {
  return items.map(item => candidate(item.email, {
    sourceUrl: item.sourceUrl && /^https:\/\//.test(item.sourceUrl) ? item.sourceUrl : null, via: item.sourceUrl ? 'page' : 'enrichment',
    name: item.name ?? null, roleTitle: item.roleTitle ?? null, pageHost: item.sourceUrl ? new URL(item.sourceUrl).hostname : organizationDomain,
  }));
}

/** Highest rank first; ties keep role inboxes ahead, then alphabetical. */
export function rankContactCandidates(candidates: ContactCandidate[]): ContactCandidate[] {
  const byAddress = new Map<string, ContactCandidate>();
  for (const item of candidates) {
    const existing = byAddress.get(item.address);
    if (!existing || item.rank > existing.rank) byAddress.set(item.address, item);
  }
  return [...byAddress.values()].sort((a, b) => b.rank - a.rank || Number(b.kind === 'role_inbox') - Number(a.kind === 'role_inbox') || a.address.localeCompare(b.address));
}
