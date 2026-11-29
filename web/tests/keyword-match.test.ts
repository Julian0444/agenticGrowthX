import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkspaceOpportunity } from '../lib/contracts/agent-workspace';
import type { DiscoveredEventView } from '../lib/contracts/discovery';
import { eventFacts } from '../lib/events/event-facts';
import { keywordMatch, matchKeywords } from '../lib/events/keyword-match';

const context = { topics: 'AI infrastructure, developer tools', audience: 'Founders and engineers', goals: ['Sponsor 1 AI infrastructure event'], geography: 'San Francisco first; worldwide alternatives when relevant', from: '2027-01-01', to: '2027-07-30' };
const event = (overrides: Partial<Parameters<typeof keywordMatch>[0]> = {}) => ({ title: 'Event', description: null, topics: [], organizer: null, city: null, country: null, startsOn: null, endsOn: null, ...overrides });

test('keywords come from the brief and project goals, without filler or city words', () => {
  assert.deepEqual(matchKeywords(context), ['ai infrastructure', 'developer tools', 'ai', 'infrastructure', 'developer', 'tools', 'founders', 'engineers']);
});

test('the score rewards matched keywords, the right place and the date window, and explains itself', () => {
  const strong = keywordMatch(event({ title: 'AI Infra Founders Summit', description: 'For founders shipping AI infrastructure and developer tools.', city: 'San Francisco', startsOn: '2027-04-01' }), context);
  assert.deepEqual(strong.matched, ['ai infrastructure', 'developer tools', 'founders']);
  assert.equal(strong.location, 'match');
  assert.equal(strong.dates, 'in_window');
  assert.ok(strong.score >= 70, `strong match scored ${strong.score}`);

  const weak = keywordMatch(event({ title: 'Gardening Expo', city: 'Berlin', startsOn: '2028-02-01' }), context);
  assert.deepEqual({ matched: weak.matched, location: weak.location, dates: weak.dates, score: weak.score }, { matched: [], location: 'elsewhere', dates: 'outside', score: 0 });

  const unknown = keywordMatch(event({ title: 'Founders Night' }), context);
  assert.deepEqual({ location: unknown.location, dates: unknown.dates }, { location: 'unknown', dates: 'unknown' }, 'missing facts are unknown, not a mismatch');
  assert.ok(unknown.score > weak.score);
});

test('event facts merge a web find with its opportunity', () => {
  const opportunity = { id: 'opp_1', title: 'LAUNCH FEST 2027', action: 'sponsor', state: 'needs_review', fit: null, rationale: 'Found on the web.', evidenceIds: ['discovered:disc_1'], catalogEventId: null, event: null } as unknown as WorkspaceOpportunity;
  const found = {
    id: 'disc_1', title: 'LAUNCH FEST 2027', startsOn: '2027-04-01', endsOn: '2027-04-02', city: 'San Francisco', country: 'US', venue: null, organizer: 'LAUNCH', url: 'https://www.launchfestival.com/',
    sources: [{ url: 'https://www.launchfestival.com/sponsorship', host: 'www.launchfestival.com' }],
    details: { description: 'The startup festival.', imageUrl: 'https://cdn.example/l.jpg', price: 'USD 99', attendanceMode: 'in person', registrationUrl: 'https://www.launchfestival.com/tickets', topics: 'startups, founders', audienceSize: '2000', sponsorTiers: ['Gold: USD 25,000'] },
  } as unknown as DiscoveredEventView;
  const facts = eventFacts(opportunity, [found]);
  assert.deepEqual({ origin: facts.origin, when: facts.startsOn, price: facts.price, topics: facts.topics, hosts: facts.sources.map(item => item.host), tiers: facts.sponsorTiers },
    { origin: 'web', when: '2027-04-01', price: 'USD 99', topics: ['startups', 'founders'], hosts: ['launchfestival.com'], tiers: ['Gold: USD 25,000'] });
});
