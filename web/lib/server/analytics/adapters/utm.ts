// UTM tags for campaign links, so registrations can be traced to the asset
// that drove them. Pure functions: the same campaign and asset always produce
// the same tags.

export interface UtmParams {
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  utm_content: string;
}

const MEDIUM: Record<string, string> = { email: 'email', linkedin: 'social', x: 'social', community: 'community', partner_kit: 'partner' };
const SOURCE: Record<string, string> = { email: 'newsletter', linkedin: 'linkedin', x: 'x', community: 'community', partner_kit: 'partner' };

export function slug(value: string, max = 40): string {
  return value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '') || 'campaign';
}

/** Tags for one asset: source and medium from the channel, campaign from its name and ID, content from the slot. */
export function utmFor(input: { campaignId: string; campaignName: string; channel: string; purpose: string }): UtmParams {
  return {
    utm_source: SOURCE[input.channel] ?? slug(input.channel, 20),
    utm_medium: MEDIUM[input.channel] ?? 'referral',
    utm_campaign: `${slug(input.campaignName, 32)}-${input.campaignId.replace(/^campaign_/, '').slice(0, 6)}`,
    utm_content: slug(input.purpose, 30),
  };
}

/** Add the tags to an http(s) URL, keeping its other parameters and replacing earlier UTM values. Other URLs are returned unchanged. */
export function tagUrl(raw: string, params: UtmParams): string {
  let url: URL;
  try { url = new URL(raw); } catch { return raw; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return raw;
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>()"']+[^\s<>()"'.,;:!?]/g;

/** Tag every link in a piece of copy. */
export function tagLinksInText(text: string, params: UtmParams): string {
  return text.replace(URL_IN_TEXT, match => tagUrl(match, params));
}

/** Read UTM tags back from a URL (for example a registration's referrer). */
export function readUtm(raw: string | null | undefined): Partial<UtmParams> {
  if (!raw) return {};
  try {
    const url = new URL(raw);
    return Object.fromEntries(['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'].map(key => [key, url.searchParams.get(key)]).filter(([, value]) => value)) as Partial<UtmParams>;
  } catch { return {}; }
}
