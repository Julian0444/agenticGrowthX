export interface CompanyBrand {
  analysis?: { summary: string; eventStrategy: string; audience: string; avoid: string; sourceUrl: string; analyzedAt: string };
  submissionId: string;
  sourceUrl: string;
  status: 'pending' | 'completed' | 'failed';
  name: string;
  logoUrl: string | null;
  imagery?: Array<{ url: string; description: string }>;
  palette: Array<{ name: string; hex: string }>;
  displayFont: string;
  bodyFont: string;
  tone: string[];
  signature: string;
  audience: string[];
  extractedAt: string | null;
  error: string | null;
}

export interface EventDesignBrief {
  submissionId: string;
  enhancedPrompt: string;
  brandName: string;
  sourceUrl: string;
  createdAt: string;
}

/** A website's host without "www.", or '' when the text is not a usable address. */
export function websiteHost(website: string): string {
  try { return new URL(website.includes('://') ? website : `https://${website}`).hostname.replace(/^www\./, '').toLowerCase(); }
  catch { return ''; }
}

/** The brand, only when it was read from this website: another company's identity is never shown. */
export function brandForWebsite(brand: CompanyBrand | null, website: string): CompanyBrand | null {
  const host = websiteHost(website);
  return brand && host && websiteHost(brand.sourceUrl) === host ? brand : null;
}
