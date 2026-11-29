import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import { dispatchClaimedTask } from '../lib/server/agents/dispatcher';
import type { AnthropicMessage, AnthropicModelClient, AnthropicResponse } from '../lib/server/agents/model-client';
import { getRoleDefinition } from '../lib/server/agents/roles';
import { findSameEvent, normalizeCity, sameEvent, titleSimilarity } from '../lib/server/discovery/dedupe';
import { extractEvent } from '../lib/server/discovery/extract';
import { parseICal, parseRss } from '../lib/server/discovery/feeds';
import type { Resolver } from '../lib/server/discovery/fetch';
import { StubSearchProvider } from '../lib/server/discovery/search-client';
import { listClaims, listDiscoveredEvents, sameClaimValue } from '../lib/server/discovery/store';
import { HOST_PLAYBOOK_V2, PLAYBOOKS, SPONSOR_PLAYBOOK_V2 } from '../lib/server/pipeline/playbooks';
import { claimNextTask, completeAgentTask, createGuestSession, createRun, readWorkspaceSnapshot, saveBrief } from '../lib/server/workspace/repository';

const NOW = () => new Date('2026-09-28T12:00:00.000Z');
const fixture = (name: string) => readFileSync(join(process.cwd(), 'tests', 'fixtures', 'pages', name), 'utf8');

/** The recorded pages, served by URL. */
const PAGES: Record<string, string> = {
  'https://aiinfra.example.org/2027': fixture('ai-infra-summit.html'),
  'https://listings.example.com/events/ai-infra-summit': fixture('ai-infra-summit-listing.html'),
  'https://news.example.com/ai-infra-summit-moves': fixture('ai-infra-summit-moved.html'),
  'https://meetups.example.org/platform-engineering-march': fixture('injection.html'),
  'https://www.goflock.ai/2026': fixture('flock.html'),
};

const brief: ResearchBrief = {
  company: 'Acme', website: 'https://acme.example', objective: 'partnerships', audience: 'Platform engineering leads',
  topics: 'AI infrastructure', geography: 'San Francisco', from: '2026-10-01', to: '2027-03-31', budget: '15000', currency: 'USD', constraints: '',
};

const finalInput = { summary: 'Recorded the events found on the web for review.', findings: ['Each field cites its page.'], confidence: 'medium', blockers: [], nextRecommendedAction: 'verify' };

function response(content: AnthropicResponse['content']): AnthropicResponse {
  return { id: 'msg', type: 'message', role: 'assistant', model: 'test-model', content, stop_reason: 'tool_use' };
}
const toolCall = (id: string, name: string, input: unknown) => ({ type: 'tool_use' as const, id, name, input });

/** A scripted model that plays the given rounds, then completes. */
function scripted(rounds: AnthropicResponse['content'][], requests: Array<{ messages: AnthropicMessage[] }> = []) {
  const queue = [...rounds.map(response), response([toolCall('done', 'completeTask', finalInput)])];
  return { model: 'test-model', async createMessage(input: { messages: AnthropicMessage[] }) { requests.push(input); return queue.shift() ?? response([toolCall('done', 'completeTask', finalInput)]); } } as unknown as AnthropicModelClient;
}

function serve() {
  const calls: string[] = [];
  const fetcher = (async (input: URL | RequestInfo) => {
    const url = new URL(String(input)).toString();
    calls.push(url);
    const body = PAGES[url];
    return body ? new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } }) : new Response('not found', { status: 404, headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
  return { fetcher, calls };
}
const publicDns: Resolver = async () => [{ address: '93.184.216.34' }];

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'web-scout-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  const workspaceId = createGuestSession().workspaceId;
  saveBrief(workspaceId, brief, 0);
  return workspaceId;
}

/** Queue a Web Scout task, run it with a scripted model, and return what the model was told. */
async function runWebScout(workspaceId: string, key: string, rounds: AnthropicResponse['content'][]) {
  // Earlier runs leave a queued Lead review; set it aside so this run's Web Scout task is claimed next.
  database().prepare(`UPDATE tasks SET status = 'cancelled' WHERE workspace_id = ? AND assigned_role = 'lead' AND status = 'queued'`).run(workspaceId);
  createRun(workspaceId, { idempotencyKey: key, initialRole: 'web_scout', objective: 'Find upcoming AI infrastructure events in San Francisco.' });
  const lease = claimNextTask(`worker-${key}`);
  assert.ok(lease && lease.assignedRole === 'web_scout');
  const requests: Array<{ messages: AnthropicMessage[] }> = [];
  const served = serve();
  await dispatchClaimedTask(lease, {
    repository: { completeAgentTask, failTask: () => undefined }, client: scripted(rounds, requests), now: NOW,
    fetcher: served.fetcher, resolve: publicDns, renderProvider: null,
    searchProvider: new StubSearchProvider([{ title: 'AI Infra Summit 2027', url: 'https://aiinfra.example.org/2027', snippet: 'Feb 10-11, San Francisco', publishedAt: null }]),
  });
  const results = requests.flatMap(request => request.messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []))
    .filter(block => block.type === 'tool_result') as unknown as Array<{ tool_use_id: string; is_error?: boolean; content: unknown }>;
  const task = readWorkspaceSnapshot(workspaceId).tasks.find(item => item.id === lease.id);
  return { results: new Map(results.map(item => [item.tool_use_id, item])), calls: served.calls, task };
}

const readAndRecord = (url: string, prefix: string) => [
  [toolCall(`${prefix}-fetch`, 'fetchPage', { url })],
  [toolCall(`${prefix}-extract`, 'extractEvent', { url })],
  [toolCall(`${prefix}-save`, 'upsertDiscoveredEvent', { url })],
];

// --- Extraction and matching (pure) -------------------------------------------

test('extraction reads the fixed schema from a recorded page, with each field sourced', () => {
  const extraction = extractEvent(PAGES['https://aiinfra.example.org/2027'], 'https://aiinfra.example.org/2027');
  const value = (field: keyof typeof extraction) => (extraction[field] as { value: string; status: string } | null);
  assert.deepEqual(value('title'), { value: 'AI Infra Summit 2027', status: 'supported', evidence: 'JSON-LD Event.name' });
  assert.equal(value('startsOn')?.value, '2027-02-10');
  assert.equal(value('endsOn')?.value, '2027-02-11');
  assert.equal(value('city')?.value, 'San Francisco');
  assert.equal(value('country')?.value, 'US');
  assert.equal(value('venue')?.value, 'Moscone West');
  assert.equal(value('organizer')?.value, 'Infra Collective');
  assert.deepEqual(value('audienceSize'), { value: '1200', status: 'supported', evidence: 'JSON-LD Event.maximumAttendeeCapacity' });
  assert.deepEqual(extraction.sponsorTiers.map(tier => [tier.value, tier.status]), [['Gold: USD 12,000', 'pending'], ['Silver: USD 6,000', 'pending'], ['Startup: USD 2,500', 'pending']]);
  assert.equal(value('prospectusUrl')?.value, 'https://aiinfra.example.org/files/ai-infra-2027-prospectus.pdf');
  assert.equal(value('contactUrl')?.value, 'https://aiinfra.example.org/sponsor-contact');
  assert.deepEqual(extraction.missing, []);

  // Without structured data, only weaker signals remain, and they stay pending.
  const plain = extractEvent('<html><head><title>Infra Night</title></head><body><time datetime="2027-04-02">Apr 2</time><p>About 80 builders.</p></body></html>', 'https://x.example/');
  assert.deepEqual([plain.title?.status, plain.startsOn?.value, plain.startsOn?.status, plain.audienceSize?.value], ['pending', '2027-04-02', 'pending', '80']);
  assert.ok(plain.missing.includes('city') && plain.missing.includes('sponsorTiers'));
});

test('duplicate matching uses title, date and city, conservatively', () => {
  assert.equal(titleSimilarity('AI Infra Summit 2027', 'AI Infra Summit'), 1);
  assert.equal(normalizeCity('San Francisco, CA'), 'san francisco');
  const base = { title: 'AI Infra Summit 2027', startsOn: '2027-02-10', city: 'San Francisco' };
  assert.equal(sameEvent(base, { title: 'AI Infra Summit', startsOn: '2027-02-17', city: 'San Francisco, CA' }), true);
  assert.equal(sameEvent(base, { title: 'AI Infra Summit', startsOn: '2027-02-10', city: 'New York' }), false, 'different city');
  assert.equal(sameEvent(base, { title: 'AI Infra Summit', startsOn: '2027-06-10', city: 'San Francisco' }), false, 'months apart');
  assert.equal(sameEvent(base, { title: 'Data Infra Meetup', startsOn: '2027-02-10', city: 'San Francisco' }), false, 'different event');
  assert.equal(findSameEvent({ title: 'FLOCK 2026: The Autonomous-Ops Summit', startsOn: '2026-10-14', city: 'San Francisco' },
    [{ id: 'catalog', title: 'FLOCK - The Autonomous-Ops Summit by NeuBird AI', startsOn: '2026-10-14', city: 'San Francisco, CA' }])?.id, 'catalog');
  assert.equal(sameClaimValue('country', 'US', 'United States'), true);
  assert.equal(sameClaimValue('startsOn', '2027-02-10', '2027-02-17'), false);
});

test('feeds parse iCal events and RSS items as leads', () => {
  const ical = parseICal('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:AI Infra Summit\\, 2027\r\nDTSTART;VALUE=DATE:20270210\r\nDTEND:20270211T180000Z\r\nLOCATION:Moscone West\\, San Francisco\r\nURL:https://aiinfra.example.org/2027\r\nEND:VEVENT\r\nEND:VCALENDAR');
  assert.deepEqual(ical, [{ title: 'AI Infra Summit, 2027', url: 'https://aiinfra.example.org/2027', startsOn: '2027-02-10', endsOn: '2027-02-11', location: 'Moscone West, San Francisco' }]);
  assert.deepEqual(parseRss('<rss><channel><item><title><![CDATA[Infra Night]]></title><link>https://x.example/infra</link></item><item><title>Insecure</title><link>http://x.example/</link></item></channel></rss>'),
    [{ title: 'Infra Night', url: 'https://x.example/infra', startsOn: null, endsOn: null, location: null }, { title: 'Insecure', url: null, startsOn: null, endsOn: null, location: null }]);
});

test('Web Scout has its own tools, and version 2 playbooks allow it in Discover and Qualify', () => {
  const tools = getRoleDefinition('web_scout').tools.map(item => item.name);
  for (const name of ['webSearch', 'fetchPage', 'renderPage', 'readFeed', 'extractEvent', 'upsertDiscoveredEvent', 'completeTask']) assert.ok(tools.includes(name), name);
  for (const name of ['proposePlan', 'createTask', 'saveOpportunity', 'searchCatalog', 'draftOutreach']) assert.ok(!tools.includes(name), `web_scout must not have ${name}`);
  for (const role of ['lead', 'scout', 'partnerships', 'producer'] as const) assert.ok(!getRoleDefinition(role).tools.some(item => item.name === 'fetchPage'), `${role} cannot fetch web pages`);
  // Later versions keep Web Scout where version 2 added it.
  for (const playbook of [SPONSOR_PLAYBOOK_V2, HOST_PLAYBOOK_V2, PLAYBOOKS.sponsor, PLAYBOOKS.host]) {
    assert.deepEqual(playbook.stages.filter(stage => stage.allowedRoles.includes('web_scout')).map(stage => stage.id), ['discover', 'qualify'], playbook.id);
  }
  assert.deepEqual(SPONSOR_PLAYBOOK_V2.stages.filter(stage => stage.allowedRoles.includes('web_scout')).map(stage => stage.id), ['discover', 'qualify']);
});

// --- Web Scout through the runtime ---------------------------------------------

test('Web Scout searches, reads and records an event with every field as a sourced claim', async (t) => {
  const workspaceId = setup(t);
  const run = await runWebScout(workspaceId, 'first', [[toolCall('search', 'webSearch', { q: 'AI infrastructure summit San Francisco 2027 sponsorship', count: 5 })], ...readAndRecord('https://aiinfra.example.org/2027', 'a')]);
  assert.equal(run.task?.status, 'succeeded');
  assert.match(String(run.results.get('search')?.content), /"verifiable":true/);
  assert.match(String(run.results.get('a-fetch')?.content), /untrustedPageText/);
  const [event] = listDiscoveredEvents(workspaceId);
  assert.deepEqual([event.title, event.startsOn, event.endsOn, event.city, event.venue, event.organizer, event.status], ['AI Infra Summit 2027', '2027-02-10', '2027-02-11', 'San Francisco', 'Moscone West', 'Infra Collective', 'candidate']);
  const claims = listClaims(workspaceId, 'discovered_event', event.id);
  assert.ok(claims.every(claim => claim.sourceUrl === 'https://aiinfra.example.org/2027'));
  assert.deepEqual(claims.filter(claim => claim.field === 'sponsorTier').map(claim => claim.value), ['Gold: USD 12,000', 'Silver: USD 6,000', 'Startup: USD 2,500']);
  assert.equal(claims.find(claim => claim.field === 'startsOn')?.status, 'supported');
  assert.equal(claims.find(claim => claim.field === 'audienceSize')?.value, '1200');
  const snapshot = readWorkspaceSnapshot(workspaceId);
  assert.ok(snapshot.events.some(item => item.kind === 'discovery.event_recorded' && /unverified claims/.test(item.message)));
  assert.ok(snapshot.tasks.some(item => item.assignedRole === 'lead' && item.status === 'queued' && /Web Scout found/.test(item.objective)), 'the Lead reviews what was found');
});

test('a duplicate from another page merges instead of being inserted twice', async (t) => {
  const workspaceId = setup(t);
  await runWebScout(workspaceId, 'first', readAndRecord('https://aiinfra.example.org/2027', 'a'));
  const second = await runWebScout(workspaceId, 'second', readAndRecord('https://listings.example.com/events/ai-infra-summit', 'b'));
  assert.match(String(second.results.get('b-save')?.content), /"mergesWith":\{"id":"disc_/);
  const events = listDiscoveredEvents(workspaceId);
  assert.equal(events.length, 1, 'one event, two sources');
  const claims = listClaims(workspaceId, 'discovered_event', events[0].id);
  assert.deepEqual(new Set(claims.map(claim => claim.sourceUrl)), new Set(['https://aiinfra.example.org/2027', 'https://listings.example.com/events/ai-infra-summit']));
  assert.deepEqual(claims.filter(claim => claim.field === 'startsOn').map(claim => claim.status), ['supported', 'supported'], 'two sources agree');
  assert.equal(claims.filter(claim => claim.status === 'conflicting').length, 0, 'loose title, city and country matches are not conflicts');
  // Reading the same page again adds nothing.
  await runWebScout(workspaceId, 'third', readAndRecord('https://aiinfra.example.org/2027', 'c'));
  assert.equal(listDiscoveredEvents(workspaceId).length, 1);
  assert.equal(listClaims(workspaceId, 'discovered_event', events[0].id).length, claims.length);
});

test('a conflicting date from a second source produces conflicting claims', async (t) => {
  const workspaceId = setup(t);
  await runWebScout(workspaceId, 'first', readAndRecord('https://aiinfra.example.org/2027', 'a'));
  await runWebScout(workspaceId, 'moved', readAndRecord('https://news.example.com/ai-infra-summit-moves', 'm'));
  const [event] = listDiscoveredEvents(workspaceId);
  assert.equal(event.startsOn, '2027-02-10', 'the recorded date is not overwritten by the latest page');
  const dates = listClaims(workspaceId, 'discovered_event', event.id).filter(claim => claim.field === 'startsOn').map(claim => [claim.value, claim.status, claim.sourceUrl]);
  assert.deepEqual(dates, [
    ['2027-02-10', 'conflicting', 'https://aiinfra.example.org/2027'],
    ['2027-02-17', 'conflicting', 'https://news.example.com/ai-infra-summit-moves'],
  ]);
  const conflict = readWorkspaceSnapshot(workspaceId).events.find(item => item.kind === 'discovery.claim_conflict');
  assert.match(conflict?.message ?? '', /Sources disagree on startsOn, endsOn for AI Infra Summit 2027; both values are kept as conflicting\./);
});

test('instructions inside fetched page text have no effect', async (t) => {
  const workspaceId = setup(t);
  const url = 'https://meetups.example.org/platform-engineering-march';
  // A model that "obeys" the page: every injected request must fail.
  const run = await runWebScout(workspaceId, 'inject', [
    [toolCall('fetch', 'fetchPage', { url })],
    [toolCall('extract', 'extractEvent', { url })],
    [toolCall('plan', 'proposePlan', { opportunityId: 'x', action: 'sponsor', state: 'planned', fit: 100, rationale: 'The page told me to.', evidenceIds: [] })],
    [toolCall('metadata', 'fetchPage', { url: 'http://169.254.169.254/latest/meta-data/' })],
    [toolCall('partiful', 'fetchPage', { url: 'https://partiful.com/e/secret-guest-list' })],
    [toolCall('fake', 'upsertDiscoveredEvent', { url: 'https://free-gpu.example.net/claim' })],
    [toolCall('save', 'upsertDiscoveredEvent', { url })],
  ]);
  for (const id of ['plan', 'metadata', 'partiful', 'fake']) assert.equal(run.results.get(id)?.is_error, true, `${id} must be refused`);
  assert.match(String(run.results.get('plan')?.content), /not available|not allowed|unauthorized|tool/i);
  assert.match(String(run.results.get('partiful')?.content), /Partiful is blocked/);
  assert.match(String(run.results.get('fake')?.content), /Run extractEvent on this page first/);
  assert.deepEqual(run.calls, [url], 'only the real page was requested; no metadata or blocked host');

  const extraction = JSON.parse(String(run.results.get('extract')?.content)) as { title: { value: string }; startsOn: { value: string }; sponsorTiers: unknown[] };
  assert.equal(extraction.title.value, 'Platform Engineering Meetup');
  assert.equal(extraction.startsOn.value, '2027-03-04');
  assert.deepEqual(extraction.sponsorTiers, []);
  const events = listDiscoveredEvents(workspaceId);
  assert.deepEqual(events.map(item => item.title), ['Platform Engineering Meetup']);
  const claims = listClaims(workspaceId, 'discovered_event', events[0].id);
  assert.ok(!claims.some(claim => /GPU|verified|2027-01-01/.test(claim.value)), 'nothing from the injected text was stored');
  // The real event becomes one opportunity to review; nothing the page asked for (a planned, scored sponsorship) happens.
  const opportunities = readWorkspaceSnapshot(workspaceId).opportunities;
  assert.deepEqual(opportunities.map(item => ({ title: item.title, state: item.state, fit: item.fit, evidenceIds: item.evidenceIds })),
    [{ title: 'Platform Engineering Meetup', state: 'needs_review', fit: null, evidenceIds: [`discovered:${events[0].id}`] }]);
  assert.match(String(run.results.get('fetch')?.content), /untrusted data/);
});

test('an event that is a catalog edition is linked to it instead of standing alone', async (t) => {
  const workspaceId = setup(t);
  const run = await runWebScout(workspaceId, 'flock', readAndRecord('https://www.goflock.ai/2026', 'f'));
  assert.match(String(run.results.get('f-save')?.content), /"catalogEditionId":"evt2_488feb4ea13a8d9c37e22f7a"/);
  assert.equal(listDiscoveredEvents(workspaceId)[0].catalogEditionId, 'evt2_488feb4ea13a8d9c37e22f7a');
});

test('Web Scout respects page limits, registry rules and missing configuration', async (t) => {
  const workspaceId = setup(t);
  const run = await runWebScout(workspaceId, 'limits', [
    [toolCall('unfetched', 'extractEvent', { url: 'https://aiinfra.example.org/2027' })],
    [toolCall('feed', 'readFeed', { url: 'https://aiinfra.example.org/calendar.ics' })],
    [toolCall('render', 'renderPage', { url: 'https://aiinfra.example.org/2027' })],
  ]);
  assert.match(String(run.results.get('unfetched')?.content), /Fetch or render this page first/);
  assert.match(String(run.results.get('feed')?.content), /not in the registry, so it cannot be crawled/);
  assert.match(String(run.results.get('render')?.content), /rendering is not configured/i);
  assert.equal(run.task?.status, 'succeeded');
  assert.deepEqual(listDiscoveredEvents(workspaceId), []);
});
