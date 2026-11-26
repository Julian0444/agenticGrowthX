// Contact enrichment providers. A provider suggests addresses for an
// organization; a suggestion without a page behind it is only a guess and
// cannot be saved as a contact. No live provider is wired yet.

function registrable(host: string): string {
  return host.toLowerCase().replace(/^www\./, '').split('.').slice(-2).join('.');
}

export interface EnrichedContact {
  email: string;
  name?: string | null;
  roleTitle?: string | null;
  /** Where the provider saw the address, if it says. */
  sourceUrl?: string | null;
}

export interface EnrichmentProvider {
  readonly name: string;
  findContacts(input: { organization: string; domain: string }): Promise<EnrichedContact[]>;
}

/** Returns fixed contacts per domain. The default when ENRICHMENT_PROVIDER=stub. */
export class StubEnrichmentProvider implements EnrichmentProvider {
  readonly name = 'stub';
  constructor(private readonly byDomain: Record<string, EnrichedContact[]> = {}) {}
  async findContacts(input: { organization: string; domain: string }): Promise<EnrichedContact[]> {
    return this.byDomain[registrable(input.domain)] ?? [];
  }
}

/** No live enrichment provider is wired yet; only the stub can be selected. */
export function enrichmentProviderFromEnv(env: Record<string, string | undefined> = process.env): EnrichmentProvider | null {
  const name = env.ENRICHMENT_PROVIDER?.trim().toLowerCase();
  if (!name || name === 'none') return null;
  if (name === 'stub') return new StubEnrichmentProvider();
  throw new Error(`ENRICHMENT_PROVIDER=${name} is not supported yet; use stub or leave it unset.`);
}
