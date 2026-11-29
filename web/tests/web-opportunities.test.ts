import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { extractEvent } from '../lib/server/discovery/extract';
import { EXIT_CRITERIA, ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { createGuestSession, createProject, discoveredEvidenceId, ensureDiscoveredOpportunity, readProjectState, saveBrief } from '../lib/server/workspace/repository';

const fixture = (name: string) => readFileSync(join(process.cwd(), 'tests', 'fixtures', 'pages', name), 'utf8');

test('a date and city written in the page text are read when there is no Event JSON-LD', () => {
  const extraction = extractEvent(fixture('written-date.html'), 'https://foundersnetwork.com/fnirl/');
  assert.deepEqual(extraction.startsOn, { value: '2027-05-04', status: 'pending', evidence: '"May 4, 2027 · San Francisco"' }, 'the date in the title year wins over last year\'s');
  assert.deepEqual(extraction.city, { value: 'San Francisco', status: 'pending', evidence: '"May 4, 2027 · San Francisco"' });
  assert.equal(extraction.endsOn, null);

  const range = extractEvent('<title>Builders Week 2027</title><p>June 12-13, 2027 | Austin</p>', 'https://example.org/week');
  assert.equal(range.startsOn?.value, '2027-06-12');
  assert.equal(range.endsOn?.value, '2027-06-13');
  assert.equal(range.city?.value, 'Austin');

  const noPlace = extractEvent('<title>Summit 2027</title><p>Sept. 9, 2027 · Venue to be announced</p>', 'https://example.org/summit');
  assert.equal(noPlace.startsOn?.value, '2027-09-09');
  assert.equal(noPlace.city, null, '"Venue to be announced" is not a city');
});

test('events found on the web become opportunities that count toward Discover', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'web-opportunities-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH; else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const workspaceId = createGuestSession().workspaceId;
  const brief: ResearchBrief = { company: 'Acme', website: 'https://acme.example', objective: 'awareness', audience: 'Founders', topics: 'AI infrastructure', geography: 'San Francisco', from: '2027-01-01', to: '2027-07-30', budget: '8000', currency: 'USD', constraints: '' };
  saveBrief(workspaceId, brief, 0);
  const project = createProject(workspaceId, { playbookId: 'sponsor-v6', goal: 'Sponsor an AI infrastructure event', budget: { amount: 8000, currency: 'USD' } });

  const first = ensureDiscoveredOpportunity(workspaceId, { discoveredEventId: 'dev_launch', title: 'LAUNCH FEST 2027', catalogEditionId: null, action: 'sponsor' });
  assert.equal(first.created, true);
  assert.deepEqual({ state: first.opportunity.state, action: first.opportunity.action, fit: first.opportunity.fit, evidenceIds: first.opportunity.evidenceIds },
    { state: 'needs_review', action: 'sponsor', fit: null, evidenceIds: [discoveredEvidenceId('dev_launch')] });
  assert.equal(ensureDiscoveredOpportunity(workspaceId, { discoveredEventId: 'dev_launch', title: 'LAUNCH FEST 2027', catalogEditionId: null, action: 'sponsor' }).created, false, 'added once');

  assert.equal(EXIT_CRITERIA.candidates_found(readProjectState(workspaceId, project.id)).met, false);
  ensureDiscoveredOpportunity(workspaceId, { discoveredEventId: 'dev_fnirl', title: 'fnIRL 2027', catalogEditionId: null, action: 'sponsor' });
  ensureDiscoveredOpportunity(workspaceId, { discoveredEventId: 'dev_agntcon', title: 'AGNTCon 2027', catalogEditionId: null, action: 'sponsor' });
  const discover = EXIT_CRITERIA.candidates_found(readProjectState(workspaceId, project.id));
  assert.deepEqual(discover, { met: true, detail: '3 candidate events with source evidence.' });
});

test('richer details: description, image, price, format, registration and topics', () => {
  const structured = extractEvent(`<script type="application/ld+json">{"@type":"Event","name":"Agents Summit 2027","startDate":"2027-03-02","description":"Two days for teams shipping AI agents.","image":{"url":"/cover.jpg"},"eventAttendanceMode":"https://schema.org/MixedEventAttendanceMode","keywords":["AI agents","LLMOps"],"offers":[{"price":"299","priceCurrency":"USD","url":"https://agents.example.org/tickets"},{"price":"149","priceCurrency":"USD"}]}</script>`, 'https://agents.example.org/2027');
  assert.deepEqual({ description: structured.description?.value, image: structured.imageUrl?.value, price: structured.price?.value, mode: structured.attendanceMode?.value, registration: structured.registrationUrl?.value, topics: structured.topics?.value },
    { description: 'Two days for teams shipping AI agents.', image: 'https://agents.example.org/cover.jpg', price: 'USD 149', mode: 'hybrid', registration: 'https://agents.example.org/tickets', topics: 'AI agents, LLMOps' });
  assert.equal(structured.price?.status, 'supported');

  const plain = extractEvent(`<title>Builders Night</title><meta name="description" content="Founders&#x27; night for AI builders"><meta property="og:image" content="https://cdn.example.org/night.png"><meta name="keywords" content="founders, AI, demos"><p>Early-bird tickets from $45. This is an in-person event.</p><a href="/rsvp">RSVP now</a>`, 'https://night.example.org/');
  assert.deepEqual({ description: plain.description?.value, image: plain.imageUrl?.value, price: plain.price?.value, mode: plain.attendanceMode?.value, registration: plain.registrationUrl?.value, topics: plain.topics?.value },
    { description: "Founders' night for AI builders", image: 'https://cdn.example.org/night.png', price: 'USD 45', mode: 'in person', registration: 'https://night.example.org/rsvp', topics: 'founders, AI, demos' });
  assert.ok([plain.description, plain.price, plain.registrationUrl].every(field => field?.status === 'pending'), 'text and meta tags stay pending until checked');
});

test('event names from page titles drop page words and site names', async () => {
  const { eventNameFromTitle } = await import('../lib/server/discovery/extract');
  assert.equal(eventNameFromTitle('Sponsor Compute 2027 | Daytona'), 'Compute 2027');
  assert.equal(eventNameFromTitle('i27 — Sponsors'), 'i27');
  assert.equal(eventNameFromTitle('Become a Sponsor | AI Infra Summit 2027'), 'AI Infra Summit 2027');
  assert.equal(eventNameFromTitle('LAUNCH FEST 2027'), 'LAUNCH FEST 2027');
  const { buildDiscoveryQueries } = await import('../lib/server/discovery/scheduler');
  const queries = buildDiscoveryQueries({ company: 'Acme', website: 'https://acme.example', objective: 'awareness', audience: 'Founders', topics: 'AI infrastructure', geography: 'San Francisco first; worldwide alternatives when relevant', from: '2027-01-01', to: '2027-07-30', budget: '8000', currency: 'USD', constraints: '' }, { goal: 'x', playbookId: 'sponsor-v6' }, new Date('2026-11-28T12:00:00Z'));
  assert.ok(queries.every(query => !/alternati|first;/.test(query)), 'the place in queries is the city, not a cut-off phrase');
  assert.match(queries[0], /San Francisco 2027/);
});
