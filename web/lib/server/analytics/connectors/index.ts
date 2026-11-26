// HTTP connectors for reading outcome data. They hold read tokens (Luma API
// key, HubSpot private app token) and live outside agent reach: the
// import-boundary test forbids lib/server/agents from importing this folder.

export const LUMA_GUESTS_URL = 'https://public-api.luma.com/v1/events/get-guests';
export const HUBSPOT_MEETINGS_SEARCH_URL = 'https://api.hubapi.com/crm/v3/objects/meetings/search';

export interface MetricConnectors {
  /** All guest-list pages for a Luma event. */
  lumaGuests?: ((eventId: string) => Promise<unknown[]>) | null;
  /** Meetings since a time, as HubSpot search result pages. */
  hubspotMeetings?: ((since: string) => Promise<unknown[]>) | null;
}

const MAX_PAGES = 20;

export function lumaGuestsConnector(apiKey: string, fetcher: typeof fetch = fetch): NonNullable<MetricConnectors['lumaGuests']> {
  return async eventId => {
    const pages: unknown[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(LUMA_GUESTS_URL);
      url.searchParams.set('event_id', eventId);
      if (cursor) url.searchParams.set('pagination_cursor', cursor);
      const response = await fetcher(url.toString(), { headers: { 'x-luma-api-key': apiKey, accept: 'application/json' } });
      if (!response.ok) throw new Error(`Luma refused the guest list (HTTP ${response.status}).`);
      const json = await response.json() as { has_more?: boolean; next_cursor?: string | null };
      pages.push(json);
      if (!json.has_more || !json.next_cursor) break;
      cursor = json.next_cursor;
    }
    return pages;
  };
}

export function hubspotMeetingsConnector(token: string, fetcher: typeof fetch = fetch): NonNullable<MetricConnectors['hubspotMeetings']> {
  return async since => {
    const pages: unknown[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await fetcher(HUBSPOT_MEETINGS_SEARCH_URL, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ filterGroups: [{ filters: [{ propertyName: 'hs_meeting_start_time', operator: 'GTE', value: since }] }], properties: ['hs_meeting_start_time', 'hs_meeting_outcome'], limit: 100, ...(after ? { after } : {}) }),
      });
      if (!response.ok) throw new Error(`HubSpot refused the meeting search (HTTP ${response.status}).`);
      const json = await response.json() as { paging?: { next?: { after?: string } } };
      pages.push(json);
      after = json.paging?.next?.after;
      if (!after) break;
    }
    return pages;
  };
}

/** Connectors configured for this deployment; none by default. */
export function connectorsFromEnv(env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch): MetricConnectors {
  const luma = env.LUMA_API_KEY?.trim();
  const hubspot = env.HUBSPOT_PRIVATE_APP_TOKEN?.trim();
  return { lumaGuests: luma ? lumaGuestsConnector(luma, fetcher) : null, hubspotMeetings: hubspot ? hubspotMeetingsConnector(hubspot, fetcher) : null };
}
