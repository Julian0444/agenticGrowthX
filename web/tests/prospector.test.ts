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
import type { Resolver } from '../lib/server/discovery/fetch';
import { StubSearchProvider } from '../lib/server/discovery/search-client';
import { StubEnrichmentProvider } from '../lib/server/outreach/enrichment-client';
import { contactsFromEnrichment, contactsFromPage, isRoleInbox, rankContactCandidates } from '../lib/server/outreach/prospecting';
import { listContacts, suppressAddress } from '../lib/server/outreach/store';
import { PLAYBOOKS } from '../lib/server/pipeline/playbooks';
import { claimNextTask, completeAgentTask, createGuestSession, createRun, readWorkspaceSnapshot, saveBrief } from '../lib/server/workspace/repository';

const PAGE_URL = 'https://aiinfra.example.org/sponsor';
const page = readFileSync(join(process.cwd(), 'tests', 'fixtures', 'pages', 'aiinfra-sponsor.html'), 'utf8');
const NOW = () => new Date('2026-09-28T12:00:00.000Z');
const publicDns: Resolver = async () => [{ address: '93.184.216.34' }];

// --- Ranking (pure) -------------------------------------------------------------

test('role inboxes on the organizer’s own site rank above named people and provider guesses', () => {
  const found = contactsFromPage(page, PAGE_URL);
  assert.deepEqual(found.map(item => item.address), [
    'sponsors@aiinfra.example.org', 'events@aiinfra.example.org', 'partnerships@eventagency.example.com', 'jane.doe@aiinfra.example.org',
  ]);
  assert.deepEqual(found.map(item => item.kind), ['role_inbox', 'role_inbox', 'role_inbox', 'person']);
  assert.equal(found[0].suggestedConsent, 'published_for_contact');
  assert.equal(found[2].officialDomain, false, 'an agency address is not the organizer’s own');
  assert.equal(found[2].suggestedConsent, 'legitimate_interest');
  assert.equal(found[3].suggestedConsent, 'legitimate_interest');
  assert.ok(found.every(item => item.sourceUrl === PAGE_URL && item.saveable));
  assert.ok(!found.some(item => /noreply|@2x|ceo@/.test(item.address)), 'no-reply, image names and addresses hidden in comments are skipped');

  const guesses = contactsFromEnrichment([{ email: 'john.smith@aiinfra.example.org', name: 'John Smith' }, { email: 'cfo@aiinfra.example.org' }], 'aiinfra.example.org');
  assert.ok(guesses.every(item => !item.saveable && item.sourceUrl === null && item.suggestedConsent === null));
  const ranked = rankContactCandidates([...guesses, ...found]);
  assert.equal(ranked[0].address, 'sponsors@aiinfra.example.org');
  assert.ok(ranked.findIndex(item => item.address === 'jane.doe@aiinfra.example.org') < ranked.findIndex(item => item.address === 'john.smith@aiinfra.example.org'), 'a sourced person beats a guess');
  assert.equal(isRoleInbox('partnerships@x.org'), true);
  assert.equal(isRoleInbox('maria@x.org'), false);
  for (const shared of ['sales@aicouncil.com', 'secretary@aistackconference.com', 'organizers@x.org', 'sponsorships2027@x.org']) assert.equal(isRoleInbox(shared), true, shared);
  for (const person of ['sam.lee@x.org', 'hiro@x.org']) assert.equal(isRoleInbox(person), false, person);
});

test('Prospector has search, fetch and contact tools only, and version 4 playbooks allow it in Engage', () => {
  const tools = getRoleDefinition('prospector').tools.map(item => item.name);
  for (const name of ['webSearch', 'fetchPage', 'findOrgContacts', 'saveContact', 'completeTask']) assert.ok(tools.includes(name), name);
  for (const name of ['draftOutreach', 'proposePlan', 'renderPage', 'upsertDiscoveredEvent']) assert.ok(!tools.includes(name), `no ${name}`);
  const consent = getRoleDefinition('prospector').tools.find(item => item.name === 'saveContact')!.input_schema as { properties: { consentBasis: { enum: string[] } } };
  assert.deepEqual(consent.properties.consentBasis.enum, ['published_for_contact', 'legitimate_interest'], 'an agent cannot claim opt-in or an existing relationship');
  assert.deepEqual(PLAYBOOKS.sponsor.stages.filter(stage => stage.allowedRoles.includes('prospector')).map(stage => stage.id), ['engage']);
});

// --- Agent ----------------------------------------------------------------------

const brief: ResearchBrief = {
  company: 'Acme', website: 'https://acme.example', objective: 'partnerships', audience: 'Platform engineering leads', topics: 'AI infrastructure',
  geography: 'San Francisco', from: '2026-10-01', to: '2027-03-31', budget: '15000', currency: 'USD', constraints: '',
};

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'prospector-'));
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

const toolCall = (id: string, name: string, input: unknown) => ({ type: 'tool_use' as const, id, name, input });
const save = (id: string, address: string, consentBasis: string, name: string | null = null) => [toolCall(id, 'saveContact', { address, name, roleTitle: null, consentBasis, opportunityId: null })];

async function runProspector(workspaceId: string, rounds: AnthropicResponse['content'][]) {
  createRun(workspaceId, { idempotencyKey: `prospect-${rounds.length}`, initialRole: 'prospector', objective: 'Find who to contact about sponsoring AI Infra Summit 2027.' });
  const lease = claimNextTask('worker-prospect');
  assert.ok(lease && lease.assignedRole === 'prospector');
  const done = toolCall('done', 'completeTask', { summary: 'Saved the sponsorship inbox.', findings: ['Role inbox from the official page.'], confidence: 'medium', blockers: [], nextRecommendedAction: 'verify' });
  const queue = [...rounds, [done]];
  const requests: Array<{ messages: AnthropicMessage[] }> = [];
  const client = { model: 'test-model', async createMessage(input: { messages: AnthropicMessage[] }) { requests.push(input); return { id: 'm', type: 'message', role: 'assistant', model: 'test-model', content: queue.shift() ?? [done], stop_reason: 'tool_use' }; } } as unknown as AnthropicModelClient;
  const fetched: string[] = [];
  const fetcher = (async (input: URL | RequestInfo) => { fetched.push(String(input)); return new Response(page, { headers: { 'content-type': 'text/html' } }); }) as typeof fetch;
  await dispatchClaimedTask(lease, {
    repository: { completeAgentTask, failTask: () => undefined }, client, now: NOW, fetcher, resolve: publicDns, renderProvider: null,
    searchProvider: new StubSearchProvider([{ title: 'Sponsor AI Infra Summit', url: PAGE_URL, snippet: 'Sponsorship packages', publishedAt: null }]),
    enrichmentProvider: new StubEnrichmentProvider({ 'example.org': [{ email: 'john.smith@aiinfra.example.org', name: 'John Smith', roleTitle: 'CEO' }] }),
  });
  const results = new Map((requests.flatMap(request => request.messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []))
    .filter(block => block.type === 'tool_result') as unknown as Array<{ tool_use_id: string; is_error?: boolean; content: string }>).map(block => [block.tool_use_id, block]));
  return { results, fetched, task: readWorkspaceSnapshot(workspaceId).tasks.find(item => item.id === lease.id) };
}

test('Prospector saves sourced role inboxes and rejects contacts without a source or with the wrong consent', async (t) => {
  const workspaceId = setup(t);
  suppressAddress(workspaceId, { address: 'events@aiinfra.example.org', reason: 'unsubscribe' });
  const run = await runProspector(workspaceId, [
    [toolCall('search', 'webSearch', { q: 'AI Infra Summit 2027 sponsorship', count: 3 })],
    [toolCall('fetch', 'fetchPage', { url: PAGE_URL })],
    [toolCall('find', 'findOrgContacts', { url: PAGE_URL, organization: 'AI Infra Summit' })],
    save('s-guess', 'john.smith@aiinfra.example.org', 'legitimate_interest', 'John Smith'),
    save('s-made-up', 'ceo@aiinfra.example.org', 'legitimate_interest', 'CEO'),
    save('s-person-published', 'jane.doe@aiinfra.example.org', 'published_for_contact', 'Jane Doe'),
    save('s-person-unnamed', 'jane.doe@aiinfra.example.org', 'legitimate_interest'),
    save('s-suppressed', 'events@aiinfra.example.org', 'published_for_contact'),
    save('s-inbox', 'sponsors@aiinfra.example.org', 'published_for_contact'),
    save('s-person', 'jane.doe@aiinfra.example.org', 'legitimate_interest', 'Jane Doe'),
  ]);
  assert.equal(run.task?.status, 'succeeded');

  const ranked = JSON.parse(run.results.get('find')!.content) as { contacts: Array<{ address: string; saveable: boolean; suppressed: boolean }> };
  assert.equal(ranked.contacts[0].address, 'sponsors@aiinfra.example.org', 'the role inbox ranks first');
  assert.equal(ranked.contacts.at(-1)?.address, 'john.smith@aiinfra.example.org', 'the provider guess ranks last');
  assert.equal(ranked.contacts.find(item => item.address === 'events@aiinfra.example.org')?.suppressed, true);

  assert.match(run.results.get('s-guess')!.content, /no source page.*needs a source URL/);
  assert.match(run.results.get('s-made-up')!.content, /returned by findOrgContacts/, 'an address the model invents is refused');
  assert.match(run.results.get('s-person-published')!.content, /only for a role inbox/);
  assert.match(run.results.get('s-person-unnamed')!.content, /needs the person's name/);
  assert.match(run.results.get('s-suppressed')!.content, /suppression list/);
  assert.notEqual(run.results.get('s-inbox')!.is_error, true);
  assert.notEqual(run.results.get('s-person')!.is_error, true);

  const contacts = listContacts(workspaceId);
  assert.deepEqual(contacts.map(item => [item.channels[0].address, item.kind, item.consentBasis]).sort(), [
    ['jane.doe@aiinfra.example.org', 'person', 'legitimate_interest'],
    ['sponsors@aiinfra.example.org', 'role_inbox', 'published_for_contact'],
  ]);
  assert.ok(contacts.every(item => item.sourceUrl === PAGE_URL && item.channels[0].sourceUrl === PAGE_URL && item.channels[0].verified === false));
  assert.equal(database().prepare(`SELECT COUNT(*) AS n FROM messages`).get()!.n, 0, 'nothing was drafted or sent');
  const events = readWorkspaceSnapshot(workspaceId).events.filter(item => item.kind === 'outreach.contact_saved');
  assert.equal(events.length, 2);
  assert.ok(events.every(item => /Nothing was sent/.test(item.message)));
  assert.ok(readWorkspaceSnapshot(workspaceId).tasks.some(task => task.assignedRole === 'lead' && task.status === 'queued'), 'Lead reviews the contacts next');
});
