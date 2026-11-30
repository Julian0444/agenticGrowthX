import assert from 'node:assert/strict';
import test from 'node:test';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { scoreFit } from '../lib/server/pipeline/scoring';

const brief: ResearchBrief = { company: 'Acme', website: 'https://acme.example', objective: 'awareness', audience: 'Founders', topics: 'AI infrastructure', geography: 'San Francisco', from: '2027-01-01', to: '2027-07-30', budget: '8000', currency: 'USD', constraints: '' };
const event = { title: 'AI Infrastructure Founders Summit', topics: ['AI infrastructure', 'founders'], category: null, city: 'San Francisco', country: 'US', modality: null, startDate: '2027-04-01', endDate: null, costs: [] };

test('an event with most details unknown cannot outrank a well-documented one', () => {
  const documented = scoreFit({ event, brief, budget: null });
  const sparse = scoreFit({ event: { ...event, title: 'Unicorn Founder Series', topics: [], city: 'San Francisco', startDate: null }, brief, budget: null });
  assert.ok(sparse.score < documented.score, `sparse ${sparse.score} should rank below documented ${documented.score}`);
  assert.ok(sparse.score < 90, 'a mostly unknown event is pulled toward 50');
  assert.ok(sparse.notes.some(note => /pulled toward 50/.test(note)));
});
