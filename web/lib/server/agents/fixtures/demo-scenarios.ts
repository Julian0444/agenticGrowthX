// Scenario data for the prepared demo and tests. Role prompts must stay
// scenario-free; put concrete amounts and replies here instead.
// Keep this module dependency-free: the client-side demo console imports it.

export interface OverBudgetSponsorshipScenario {
  messageId: string;
  currency: string;
  sponsorshipOffer: number;
  budget: number;
  /** The organizer's simulated reply. */
  replyMessage: string;
  /** Short quote shown in the demo console. */
  replyQuote: string;
  /** How Partnerships summarizes the reply. */
  replySummary: string;
  confirmedFacts: string[];
  unknowns: string[];
  /** A provisional Lead rationale that follows the over-budget rule. */
  provisionalRationale: string;
}

function money(amount: number, currency: string): string {
  return currency === 'USD' ? `$${amount.toLocaleString('en-US')}` : `${currency} ${amount.toLocaleString('en-US')}`;
}

/** An organizer quotes a sponsorship above the budget and offers a workshop with no price yet. */
export function overBudgetSponsorshipScenario(input: {
  sponsorshipOffer: number;
  budget: number;
  currency?: string;
  messageId?: string;
}): OverBudgetSponsorshipScenario {
  const currency = input.currency ?? 'USD';
  const offer = money(input.sponsorshipOffer, currency);
  const budget = money(input.budget, currency);
  return {
    messageId: input.messageId ?? `demo-organizer-sponsor-${input.sponsorshipOffer}-v1`,
    currency,
    sponsorshipOffer: input.sponsorshipOffer,
    budget: input.budget,
    replyMessage: `Thanks for reaching out. Sponsorship is ${currency} ${input.sponsorshipOffer.toLocaleString('en-US')}. We can also offer a workshop, but its price has not been confirmed.`,
    replyQuote: `Sponsorship is ${currency} ${input.sponsorshipOffer.toLocaleString('en-US')}. A workshop is available; its price is still unknown.`,
    replySummary: `The reply offers sponsorship at ${offer}; workshop pricing remains unknown.`,
    confirmedFacts: [`The simulated sponsorship offer is ${offer}.`],
    unknowns: ['Workshop price is unknown.'],
    provisionalRationale: `Provisional: the ${offer} sponsorship exceeds the ${budget} budget; workshop price remains unknown.`,
  };
}

/** The scenario the prepared demo plays: a USD 5,000 sponsorship against a USD 2,000 budget. */
export const PREPARED_DEMO_OVER_BUDGET = overBudgetSponsorshipScenario({
  sponsorshipOffer: 5000,
  budget: 2000,
  messageId: 'demo-organizer-sponsor-5000-v1',
});
