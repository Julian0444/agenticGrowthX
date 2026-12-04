import type { WorkspaceOpportunity } from '../contracts/agent-workspace';
import type { DiscoveredEventView } from '../contracts/discovery';

// One shape for everything known about an event, whether it came from the
// research catalog or from a page Web Scout read. Every value is a claim from a
// source; nothing here is filled in by an agent.

export interface EventFacts {
  origin: 'catalog' | 'web' | 'own';
  title: string;
  startsOn: string | null;
  endsOn: string | null;
  city: string | null;
  country: string | null;
  venue: string | null;
  organizer: string | null;
  description: string | null;
  topics: string[];
  imageUrl: string | null;
  price: string | null;
  attendanceMode: string | null;
  registrationUrl: string | null;
  audienceSize: string | null;
  sponsorTiers: string[];
  sources: Array<{ url: string; host: string }>;
}

const host = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } };

/** The web find an opportunity was made from, if any. */
export function discoveredFor(opportunity: WorkspaceOpportunity, discovered: DiscoveredEventView[]): DiscoveredEventView | undefined {
  const id = opportunity.evidenceIds.find(item => item.startsWith('discovered:'))?.slice('discovered:'.length);
  return id ? discovered.find(item => item.id === id) : undefined;
}

export function eventFacts(opportunity: WorkspaceOpportunity, discovered: DiscoveredEventView[]): EventFacts {
  const web = discoveredFor(opportunity, discovered);
  const catalog = opportunity.event ?? null;
  const urls = [...new Set([...(web?.sources.map(item => item.url) ?? []), ...(catalog?.url ? [catalog.url] : [])])];
  return {
    origin: opportunity.action === 'host' ? 'own' : web ? 'web' : 'catalog',
    title: opportunity.title,
    startsOn: web?.startsOn ?? catalog?.startDate?.slice(0, 10) ?? null,
    endsOn: web?.endsOn ?? catalog?.endDate?.slice(0, 10) ?? null,
    city: web?.city ?? catalog?.city ?? null,
    country: web?.country ?? catalog?.country ?? null,
    venue: web?.venue ?? null,
    organizer: web?.organizer ?? null,
    description: web?.details.description ?? null,
    // Topic tags without the year, the city or the event's own name, which are shown elsewhere.
    topics: [...new Set([...(web?.details.topics?.split(',').map(item => item.trim()).filter(Boolean) ?? []), ...(catalog?.topics ?? [])])]
      .filter(topic => !/^\d{4}$/.test(topic) && ![web?.city ?? catalog?.city, opportunity.title].some(other => other && other.toLowerCase().includes(topic.toLowerCase()))),
    imageUrl: web?.details.imageUrl ?? null,
    price: web?.details.price ?? null,
    attendanceMode: web?.details.attendanceMode ?? catalog?.modality ?? null,
    registrationUrl: web?.details.registrationUrl ?? null,
    audienceSize: web?.details.audienceSize ?? null,
    sponsorTiers: web?.details.sponsorTiers ?? [],
    sources: urls.map(url => ({ url, host: host(url) })),
  };
}
