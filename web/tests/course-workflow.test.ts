import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, database } from '@growthx/storage';
import type { ResearchBrief } from '../lib/contracts/event-gtm';
import type { FeedbackComment } from '../lib/contracts/materials';
import { AgentModelConfigurationError, type AgentModelClient, type AnthropicMessage, type AnthropicResponse, type AnthropicTool } from '../lib/server/agents/model-client';
import { configuredProviders, defaultModelClient, providerStatus } from '../lib/server/agents/model-providers';
import { schemaProblem } from '../lib/server/course/agent-loop';
import { sourceMentionsAmount } from '../lib/server/course/checks';
import { raiseConflictTool, type StagedConflict } from '../lib/server/course/agents';
import { judgeEvidence } from '../lib/server/course/evidence';
import { approvePattern, authorizeExecution, editInstruction, enable, InstructionError, readInstruction, transition, withdraw } from '../lib/server/course/instructions';
import { briefsForRun, CourseRunError, enqueueRun, listBriefs, listPatterns, listRuns, processRun } from '../lib/server/course/orchestrator';
import { revisionBriefHandoff } from '../lib/server/course/handoff';
import { resetMaterials, ResetError } from '../lib/server/course/reset';
import { getRoleDefinition } from '../lib/server/agents/roles';
import { CourseStubClient } from '../lib/server/course/stub-client';
import { usageTotals } from '../lib/server/course/usage';
import { addComment, addSource, listMaterials, raiseConflict, resolveConflict } from '../lib/server/materials/store';
import { ensurePlaybooks } from '../lib/server/pipeline/playbooks';
import { createGuestSession, createProject, saveBrief } from '../lib/server/workspace/repository';

const HISTORY = [
  'round,author,draft,campaign,comment',
  '1,Maya,invite v1,Spring summit,Merge the duplicate comments from Slack and email into one list.',
  '1,Leo,invite v1,Fall meetup,Merge the duplicate comments from the thread into one list before revising.',
  '',
].join('\n');
const CURRENT = [
  'round,author,draft,comment',
  '1,Maya,invite v1,"Shorten the intro, it buries the date."',
  '1,Leo,invite v1,Keep the long intro; sponsors liked the story.',
  '1,Ana,invite v1,Put the venue address on its own line.',
  '',
].join('\n');

function setup(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'course-'));
  const previousPath = process.env.EVENT_GTM_WORKSPACE_PATH;
  process.env.EVENT_GTM_WORKSPACE_PATH = join(directory, 'workspace.sqlite');
  t.after(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.EVENT_GTM_WORKSPACE_PATH;
    else process.env.EVENT_GTM_WORKSPACE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  ensurePlaybooks();
  const workspace = () => {
    const workspaceId = createGuestSession().workspaceId;
    saveBrief(workspaceId, { company: 'Acme', website: 'https://acme.example', objective: 'partnerships', audience: 'Platform leads', topics: 'AI', geography: 'San Francisco', from: '', to: '', budget: '', currency: 'USD', constraints: '' } as ResearchBrief, 0);
    const projectId = createProject(workspaceId, { playbookId: 'sponsor-v4', goal: 'Sponsor AI infra events', budget: { amount: 15000, currency: 'USD' } }).id;
    return { workspaceId, projectId };
  };
  const main = workspace();
  addSource(main.workspaceId, { projectId: main.projectId, kind: 'past_material', title: 'History', filename: 'history.csv', content: HISTORY, addedBy: 'u' });
  const current = addSource(main.workspaceId, { projectId: main.projectId, kind: 'past_material', title: 'This round', filename: 'current.csv', content: CURRENT, addedBy: 'u' });
  const reply = addSource(main.workspaceId, { projectId: main.projectId, kind: 'organizer_reply', title: 'Organizer reply', content: 'Booths are $8,000. Workshop pricing is not set yet.', addedBy: 'u' });
  return { ...main, current: current.comments, replyId: reply.source.id, second: workspace() };
}

/** A scripted model: `script` picks each response from the tools offered and the call number. */
class ScriptedClient implements AgentModelClient {
  readonly model = 'scripted';
  calls: Array<{ tools: string[]; messages: AnthropicMessage[] }> = [];
  constructor(private readonly script: (tools: string[], call: number, messages: AnthropicMessage[]) => AnthropicResponse) {}
  async createMessage(input: { system: string; messages: AnthropicMessage[]; tools: AnthropicTool[] }): Promise<AnthropicResponse> {
    const tools = input.tools.map(item => item.name);
    this.calls.push({ tools, messages: input.messages });
    return this.script(tools, this.calls.length, input.messages);
  }
}
const toolCall = (name: string, input: Record<string, unknown>, usage?: { input_tokens: number; output_tokens: number }): AnthropicResponse => ({
  id: 'r', type: 'message', role: 'assistant', model: 'scripted', content: [{ type: 'tool_use', id: `t${Math.random()}`, name, input }], stop_reason: 'tool_use', ...(usage ? { usage } : {}),
});
const brief = (revisions: Array<{ change: string; commentIds: string[] }>, costs: unknown[] = []) => toolCall('submitRevisionBrief', {
  groups: [], requestedRevisions: revisions.map(item => ({ ...item, priority: 'high' })), checklist: revisions.map(item => ({ item: item.change, commentIds: item.commentIds })), costs,
});
const noFindings = toolCall('finishReview', { verdict: 'No further problems.' });

const comment = (id: string, campaign: string | null, round: string, body: string): FeedbackComment => ({
  id, projectId: 'p', sourceRecordId: 's', campaignLabel: campaign, reviewRound: round, draftLabel: 'v1', author: 'a', authorKind: 'human', body, createdAt: '',
});

test('evidence needs two independent examples on one basis, with verbatim excerpts', () => {
  const comments = [comment('a', 'Spring', '1', 'Merge duplicate comments'), comment('b', 'Fall', '1', 'Merge the duplicates again'), comment('c', 'Spring', '2', 'Merge duplicate notes'), comment('d', 'Spring', '1', 'Merge duplicate comments too')];
  assert.deepEqual([judgeEvidence([{ commentId: 'a', excerpt: 'merge duplicate' }, { commentId: 'b', excerpt: 'Merge the duplicates' }], comments, 'feedback_consolidation')].map(v => [v.status, v.basis, v.independentCount])[0], ['proposable', 'campaign', 2]);
  assert.deepEqual([judgeEvidence([{ commentId: 'a', excerpt: 'Merge' }, { commentId: 'c', excerpt: 'Merge' }], comments, 'feedback_consolidation')].map(v => [v.status, v.basis])[0], ['proposable', 'review_round']);
  const sameRound = judgeEvidence([{ commentId: 'a', excerpt: 'Merge' }, { commentId: 'd', excerpt: 'Merge' }], comments, 'feedback_consolidation');
  assert.equal(sameRound.status, 'insufficient_evidence', 'two comments in one round of one campaign are one example');
  const invented = judgeEvidence([{ commentId: 'a', excerpt: 'Merge' }, { commentId: 'b', excerpt: 'not in the comment' }, { commentId: 'zzz', excerpt: 'x' }], comments, 'feedback_consolidation');
  assert.equal(invented.status, 'insufficient_evidence');
  assert.equal(invented.invalid.length, 2, 'an invented excerpt and a missing comment are excluded');
  assert.equal(judgeEvidence([{ commentId: 'a', excerpt: 'Merge' }, { commentId: 'b', excerpt: 'Merge' }], comments, 'send_reminders').status, 'insufficient_evidence');
});

test('tool inputs are schema-checked, including nullable fields', () => {
  assert.equal(schemaProblem({ type: ['number', 'null'] }, null), null);
  assert.equal(schemaProblem({ type: ['number', 'null'] }, 5), null);
  assert.match(String(schemaProblem({ type: ['number', 'null'] }, 'five')), /number or null/);
  assert.match(String(schemaProblem({ type: 'object', properties: {}, required: ['x'], additionalProperties: false }, {})), /input\.x is required/);
  assert.ok(sourceMentionsAmount('Booths are $8,000.', 8000));
  assert.ok(!sourceMentionsAmount('Booths are $8,000.', 5000));
});

const directAnthropic = {
  AGENT_MODEL_PROVIDER: 'anthropic',
  ANTHROPIC_API_KEY: 'test-anthropic-key',
  ANTHROPIC_MODEL: 'claude-test-model',
  ANTHROPIC_WORKSPACE_ID: 'wrkspc_test',
  OPENROUTER_API_KEY: 'test-openrouter-key',
  OPENROUTER_MODEL: 'test/other-model',
  CLAUDE_SDK_MODEL: 'test-sdk-model',
  BRAINBASE_API_KEY: 'test-brainbase-key',
};

test('explicit Anthropic has no fallback and reports which required configuration is missing', () => {
  assert.deepEqual(configuredProviders(directAnthropic), ['anthropic']);
  assert.deepEqual(providerStatus(directAnthropic), { provider: 'anthropic', configured: true });
  for (const field of ['ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'ANTHROPIC_WORKSPACE_ID']) {
    for (const value of [undefined, '  ']) {
      const incomplete = { ...directAnthropic, [field]: value };
      assert.deepEqual(configuredProviders(incomplete), ['anthropic']);
      assert.deepEqual(providerStatus(incomplete), { provider: 'anthropic', configured: false });
      assert.throws(() => defaultModelClient(incomplete), (error: unknown) =>
        error instanceof AgentModelConfigurationError && error.message.includes(field));
    }
  }
});

test('the worker-selected Anthropic client completes a Materials analysis through the Messages API', async (t) => {
  const { workspaceId, projectId } = setup(t);
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(url, init));
    return Response.json(toolCall('finishAnalysis', { summary: 'Feedback history checked.' }));
  });
  const client = defaultModelClient(directAnthropic);
  const run = enqueueRun(workspaceId, projectId, { kind: 'analyze', configuration: 'full' });
  const result = await processRun(workspaceId, run.id, { client });
  assert.equal(result.status, 'done', result.detail ?? '');
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.get('x-api-key'), directAnthropic.ANTHROPIC_API_KEY);
  assert.equal(request.headers.get('anthropic-workspace-id'), directAnthropic.ANTHROPIC_WORKSPACE_ID);
  const body = await request.json() as { model: string; tools: AnthropicTool[]; messages: AnthropicMessage[] };
  assert.equal(body.model, directAnthropic.ANTHROPIC_MODEL);
  assert.ok(body.tools.some(item => item.name === 'finishAnalysis'));
  assert.match(String(body.messages[0].content), /Merge the duplicate comments from Slack and email/);
});

test('a rejected Anthropic key fails the Materials run without contacting another provider', async (t) => {
  const { workspaceId, projectId } = setup(t);
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL) => {
    urls.push(String(url));
    return Response.json({ error: { message: 'Invalid API key.' } }, { status: 401 });
  });
  const run = enqueueRun(workspaceId, projectId, { kind: 'analyze', configuration: 'full' });
  const result = await processRun(workspaceId, run.id, { client: defaultModelClient(directAnthropic) });
  assert.equal(result.status, 'failed');
  assert.match(result.detail ?? '', /Anthropic API 401/);
  assert.deepEqual(urls, ['https://api.anthropic.com/v1/messages']);
});

test('full flow with the stub model: analysis, human approval and enablement, consolidation and review', async (t) => {
  const { workspaceId, projectId } = setup(t);
  const client = new CourseStubClient();
  const analysis = await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'analyze', configuration: 'full' }).id, { client });
  assert.equal(analysis.status, 'done', analysis.detail ?? '');
  const [pattern] = listPatterns(workspaceId, projectId);
  assert.equal(pattern.status, 'proposable');

  assert.throws(() => enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'full' }), CourseRunError, 'nothing runs without an approved instruction');
  const approved = approvePattern(workspaceId, pattern.id, { actor: 'guest:user_1' });
  assert.deepEqual(approved.history.map(event => event.action), ['propose', 'approve']);
  assert.throws(() => enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'full', instructionVersionId: approved.id }), /not enabled/);
  enable(workspaceId, approved.id, projectId, 'guest:user_1');

  const run = await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'full', instructionVersionId: approved.id }).id, { client });
  assert.equal(run.status, 'done', run.detail ?? '');
  const [result] = briefsForRun(workspaceId, run.id);
  assert.equal(result.outputStatus, 'PASSED');
  assert.equal(result.instructionVersionId, approved.id);
  assert.equal(result.content.requestedRevisions.length, 3);
  const totals = usageTotals({ runIds: [analysis.id, run.id] });
  assert.ok(totals.calls >= 3);
  assert.equal(totals.unavailableCalls, totals.calls, 'the stub reports no tokens, so every call is unavailable, not zero');
  assert.equal(totals.inputTokens, 0);
});

test('starting over archives the whole flow without deleting it, and turns the instruction off here', async (t) => {
  const { workspaceId, projectId, second } = setup(t);
  const client = new CourseStubClient();
  await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'analyze', configuration: 'full' }).id, { client });
  const approved = approvePattern(workspaceId, listPatterns(workspaceId, projectId)[0].id, { actor: 'guest:user_1' });
  enable(workspaceId, approved.id, projectId, 'guest:user_1');
  await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'full', instructionVersionId: approved.id }).id, { client });
  const before = listMaterials(workspaceId, projectId);
  assert.ok(before.comments.length > 0 && listBriefs(workspaceId, projectId).length > 0);

  assert.throws(() => resetMaterials(second.workspaceId, projectId, 'guest:user_2'), ResetError, 'another workspace cannot reset this project');
  const result = resetMaterials(workspaceId, projectId, 'guest:user_1');
  assert.equal(result.counts.feedback_comments, before.comments.length);
  assert.equal(result.instructionsTurnedOff, 1);

  const after = listMaterials(workspaceId, projectId);
  assert.deepEqual([after.sources.length, after.comments.length, after.conflicts.length, after.decisions.length], [0, 0, 0, 0]);
  assert.deepEqual([listPatterns(workspaceId, projectId).length, listBriefs(workspaceId, projectId).length, listRuns(workspaceId, projectId).length], [0, 0, 0]);
  const kept = database().prepare('SELECT COUNT(*) AS n FROM feedback_comments WHERE project_id = ?').get(projectId) as { n: number };
  assert.equal(Number(kept.n), before.comments.length, 'archived, not deleted');
  const instruction = readInstruction(workspaceId, approved.id);
  assert.equal(instruction.status, 'approved', 'the instruction itself is kept');
  assert.equal(instruction.enabledProjectIds.includes(projectId), false, 'but it is off here until a person turns it on again');
  assert.throws(() => enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'full', instructionVersionId: approved.id }), /not enabled/);

  // New feedback starts a clean flow: only it is visible to people and agents.
  addSource(workspaceId, { projectId, kind: 'past_material', title: 'Fresh', filename: 'fresh.csv', content: 'round,author,draft,comment\n1,Ana,invite v2,Lead with the date.\n', addedBy: 'u' });
  assert.deepEqual(listMaterials(workspaceId, projectId).comments.map(item => item.body), ['Lead with the date.']);
});

test('starting over is refused while an agent is working', (t) => {
  const { workspaceId, projectId } = setup(t);
  enqueueRun(workspaceId, projectId, { kind: 'analyze', configuration: 'full' });
  assert.throws(() => resetMaterials(workspaceId, projectId, 'guest:user_1'), /still working/);
  assert.equal(listMaterials(workspaceId, projectId).comments.length > 0, true, 'nothing was archived');
});

test('execution is refused for proposed, disabled, revoked and not-enabled instructions', async (t) => {
  const { workspaceId, projectId, second } = setup(t);
  await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'analyze', configuration: 'full' }).id, { client: new CourseStubClient() });
  const [pattern] = listPatterns(workspaceId, projectId);
  const v1 = approvePattern(workspaceId, pattern.id, { actor: 'guest:user_1' });
  assert.throws(() => authorizeExecution(workspaceId, v1.id, projectId), /not enabled/);
  enable(workspaceId, v1.id, projectId, 'guest:user_1');
  assert.equal(authorizeExecution(workspaceId, v1.id, projectId).status, 'approved');
  assert.throws(() => authorizeExecution(second.workspaceId, v1.id, projectId), /not in this workspace/, 'another workspace cannot run it');

  transition(workspaceId, v1.id, 'disable', 'guest:user_1');
  assert.throws(() => authorizeExecution(workspaceId, v1.id, projectId), /disabled/);
  assert.throws(() => enable(workspaceId, v1.id, projectId, 'guest:user_1'), /Only an approved/);
  transition(workspaceId, v1.id, 'restore', 'guest:user_1');
  assert.equal(authorizeExecution(workspaceId, v1.id, projectId).status, 'approved', 'restore brings it back with its enablement');

  const v2 = editInstruction(workspaceId, v1.id, { text: 'After each round, merge duplicate comments and list every disagreement first.', actor: 'guest:user_1' });
  assert.equal(v2.status, 'proposed');
  assert.deepEqual(v2.enabledProjectIds, [], 'enablement does not carry over to a new version');
  assert.throws(() => authorizeExecution(workspaceId, v2.id, projectId), /proposed/);
  assert.equal(readInstruction(workspaceId, v1.id).text, v1.text, 'the old version is unchanged');
  assert.throws(() => transition(workspaceId, v2.id, 'restore', 'guest:user_1'), /cannot be restored/);
  assert.equal(readInstruction(workspaceId, v2.id).status, 'proposed', 'a refused move changes nothing');

  const otherProject = createProject(workspaceId, { playbookId: 'sponsor-v4', goal: 'Second campaign', budget: { amount: 5000, currency: 'USD' } }).id;
  assert.throws(() => enable(workspaceId, v1.id, otherProject, 'guest:user_1'), /scoped to its own project/);
  withdraw(workspaceId, v1.id, projectId, 'guest:user_1');
  assert.throws(() => authorizeExecution(workspaceId, v1.id, projectId), /not enabled/);

  transition(workspaceId, v1.id, 'revoke', 'guest:user_1');
  assert.throws(() => transition(workspaceId, v1.id, 'restore', 'guest:user_1'), InstructionError);
  assert.throws(() => database().prepare(`UPDATE instruction_events SET actor = 'x'`).run(), /append-only/);
  assert.throws(() => database().prepare('DELETE FROM instruction_events').run(), /append-only/);
  assert.throws(() => database().prepare(`UPDATE instruction_versions SET text = 'x'`).run(), /cannot be changed/);
});

test('a revocation that lands during execution leaves the result unapplied', async (t) => {
  const { workspaceId, projectId } = setup(t);
  await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'analyze', configuration: 'full' }).id, { client: new CourseStubClient() });
  const version = approvePattern(workspaceId, listPatterns(workspaceId, projectId)[0].id, { actor: 'guest:user_1' });
  enable(workspaceId, version.id, projectId, 'guest:user_1');
  const queued = enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'full', instructionVersionId: version.id });
  const ids = listMaterials(workspaceId, projectId).comments.filter(item => item.campaignLabel === null).map(item => item.id);
  const racing = new ScriptedClient(() => {
    transition(workspaceId, version.id, 'revoke', 'guest:user_1');
    return toolCall('raiseConflict', { commentIds: ids.slice(0, 2), summary: 'Intro length' });
  });
  let call = 0;
  const client: AgentModelClient = { model: 'scripted', createMessage: async input => (++call === 1 ? racing.createMessage(input) : brief([{ change: 'Venue line', commentIds: [ids[2]] }])) };
  const run = await processRun(workspaceId, queued.id, { client });
  assert.equal(run.status, 'failed');
  assert.match(run.detail ?? '', /Stale result, not applied: The instruction is revoked/);
  assert.equal(briefsForRun(workspaceId, run.id).length, 0, 'no brief is saved');
  assert.equal(listMaterials(workspaceId, projectId).conflicts.length, 0, 'the staged conflict is not saved either');
});

test('a revocation that lands while Review runs sets the brief aside instead of passing it', async (t) => {
  const { workspaceId, projectId } = setup(t);
  await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'analyze', configuration: 'full' }).id, { client: new CourseStubClient() });
  const version = approvePattern(workspaceId, listPatterns(workspaceId, projectId)[0].id, { actor: 'guest:user_1' });
  enable(workspaceId, version.id, projectId, 'guest:user_1');
  const queued = enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'full', instructionVersionId: version.id });
  const ids = listMaterials(workspaceId, projectId).comments.filter(item => item.campaignLabel === null).map(item => item.id);
  const client = new ScriptedClient(tools => {
    if (!tools.includes('finishReview')) return brief([{ change: 'Venue line', commentIds: [ids[2]] }]);
    transition(workspaceId, version.id, 'revoke', 'guest:user_1');
    return noFindings;
  });
  const run = await processRun(workspaceId, queued.id, { client });
  assert.equal(run.status, 'failed');
  assert.match(run.detail ?? '', /Stale result, not applied: The instruction is revoked/);
  assert.deepEqual(briefsForRun(workspaceId, run.id).map(item => item.outputStatus), ['superseded'], 'the reviewed brief is not PASSED');
  assert.equal(revisionBriefHandoff(workspaceId, projectId).available, false, 'nothing is handed to the agents that write invitations');
});

test('a Review agent that calls no tool does not pass the brief on the automated checks alone', async (t) => {
  const { workspaceId, projectId, current } = setup(t);
  const prose: AnthropicResponse = { id: 'r', type: 'message', role: 'assistant', model: 'scripted', content: [{ type: 'text', text: 'The brief looks fine to me.' }], stop_reason: 'end_turn' };
  const client = new ScriptedClient(tools => tools.includes('finishReview') ? prose : brief([{ change: 'Shorten the intro', commentIds: [current[0].id] }]));
  const run = await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'team' }).id, { client });
  assert.equal(run.status, 'done');
  assert.match(run.detail ?? '', /Review agent did not complete its review/);
  const [written] = briefsForRun(workspaceId, run.id);
  assert.equal(written.outputStatus, 'needs_human_review');
  assert.ok(written.findings.some(item => item.foundBy === 'check' && item.severity === 'blocking' && /did not complete its review/.test(item.problem) && /no_tool_call/.test(item.evidence)));
  assert.equal(client.calls.filter(call => call.tools.includes('submitRevisionBrief')).length, 1, 'an unreviewed brief is not sent back for correction');
});

test('blocking findings get at most two corrections, then the brief needs a person', async (t) => {
  const { workspaceId, projectId } = setup(t);
  const client = new ScriptedClient(tools => tools.includes('finishReview') ? noFindings : brief([{ change: 'Invented change', commentIds: ['comment_missing'] }]));
  const run = await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'team' }).id, { client });
  const briefs = briefsForRun(workspaceId, run.id);
  assert.deepEqual(briefs.map(item => [item.attempt, item.outputStatus]), [[1, 'superseded'], [2, 'superseded'], [3, 'needs_human_review']]);
  assert.ok(briefs[2].findings.some(item => item.severity === 'blocking' && /does not exist/.test(item.problem)));
  const corrections = client.calls.filter(call => call.tools.includes('submitRevisionBrief')).slice(1);
  assert.ok(corrections.every(call => String(call.messages[0].content).includes('reviewFindingsToFix')), 'each correction sees the findings to fix');
});

test('unknown prices stay unknown, open conflicts are not settled, and review findings come back', async (t) => {
  const { workspaceId, projectId, current, replyId } = setup(t);
  raiseConflict(workspaceId, { projectId, commentIds: [current[0].id, current[1].id], summary: 'Shorten or keep the intro', raisedBy: 'guest:user_1' });
  let consolidations = 0;
  const client = new ScriptedClient(tools => {
    if (tools.includes('finishReview')) return consolidations === 1 ? toolCall('addFinding', { severity: 'warning', problem: 'Tone could be warmer.', evidence: 'requestedRevisions[0]' }) : noFindings;
    consolidations += 1;
    return consolidations === 1
      ? brief([{ change: 'Shorten the intro', commentIds: [current[0].id] }, { change: 'Venue on its own line', commentIds: [current[2].id] }], [{ item: 'Workshop', amount: 5000, currency: 'USD', sourceRecordId: replyId, status: 'known' }])
      : brief([{ change: 'Venue on its own line', commentIds: [current[2].id] }], [{ item: 'Booth', amount: 8000, currency: 'USD', sourceRecordId: replyId, status: 'known' }, { item: 'Workshop', amount: null, currency: null, sourceRecordId: null, status: 'unknown' }]);
  });
  const run = await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'team' }).id, { client });
  const [first, second] = briefsForRun(workspaceId, run.id);
  const problems = first.findings.filter(item => item.severity === 'blocking').map(item => item.problem).join('\n');
  assert.match(problems, /part of an open conflict/);
  assert.match(problems, /no saved source states it/);
  assert.equal(second.outputStatus, 'PASSED');
  assert.deepEqual(second.findings.filter(item => item.severity === 'blocking'), []);
  assert.equal(second.content.openConflicts.length, 1, 'the conflict is listed, not resolved');
  assert.equal(second.content.approvedDecisions.length, 0, 'no decision is invented');
});

test('raiseConflict refuses comments a conflict already covers, open or resolved by a person', () => {
  const comments = ['a', 'b', 'c', 'd'].map(id => comment(id, null, '1', `Comment ${id}`));
  const conflict = (id: string, commentIds: string[], status: 'open' | 'resolved') => ({ id, projectId: 'p', summary: 's', commentIds, raisedBy: 'x', status, resolution: status === 'resolved' ? 'Go with b' : null, resolvedBy: null, resolvedAt: null, createdAt: '' });
  const staged: StagedConflict[] = [];
  const tool = raiseConflictTool(staged, comments, [conflict('open1', ['a', 'b'], 'open'), conflict('done1', ['c', 'd'], 'resolved')]);
  assert.throws(() => tool.handle({ commentIds: ['a', 'b'], summary: 'Tone again' }), /already recorded and open \(open1\)/);
  assert.throws(() => tool.handle({ commentIds: ['d', 'c'], summary: 'Tone again' }), /already resolved this conflict \(done1\): Go with b/);
  assert.deepEqual(tool.handle({ commentIds: ['a', 'c'], summary: 'A new disagreement' }), { staged: true });
  assert.throws(() => tool.handle({ commentIds: ['c', 'a'], summary: 'Same again' }), /already raised a conflict covering these comments/);
  assert.equal(staged.length, 1);
});

test('after a person resolves a conflict, rewriting the brief does not reopen it', async (t) => {
  const { workspaceId, projectId, current } = setup(t);
  const [maya, leo, ana] = current;
  const raised = raiseConflict(workspaceId, { projectId, commentIds: [maya.id, leo.id], summary: 'Shorten or keep the intro', raisedBy: 'workflow_agent' });
  resolveConflict(workspaceId, raised.id, { resolution: 'Go with Leo: keep the long intro.', resolvedBy: 'guest:user_1' });
  let workflowData = '';
  let refusal = '';
  const client = new ScriptedClient((tools, call, messages) => {
    if (tools.includes('finishReview')) return noFindings;
    if (call === 1) {
      workflowData = JSON.stringify(messages[0].content);
      return toolCall('raiseConflict', { commentIds: [maya.id, leo.id], summary: 'Maya and Leo disagree about the intro' });
    }
    const last = messages.at(-1)?.content;
    refusal = Array.isArray(last) ? String((last[0] as { content?: unknown }).content ?? '') : '';
    return brief([{ change: 'Keep the long intro, as decided', commentIds: [leo.id] }, { change: 'Venue on its own line', commentIds: [ana.id] }]);
  });
  const run = await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'team' }).id, { client });
  assert.match(workflowData, /resolvedConflicts/, 'the Workflow agent is told what a person settled');
  assert.match(refusal, /A person already resolved this conflict/);
  const conflicts = listMaterials(workspaceId, projectId).conflicts;
  assert.equal(conflicts.length, 1, 'no duplicate conflict');
  assert.equal(conflicts[0].status, 'resolved');
  const [only] = briefsForRun(workspaceId, run.id);
  assert.equal(only.outputStatus, 'PASSED');
  assert.equal(only.content.openConflicts.length, 0);
  assert.equal(only.content.resolvedConflicts.length, 1);
});

test('the single-agent configuration has no Review agent and records its own patterns', async (t) => {
  const { workspaceId, projectId } = setup(t);
  const run = await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'single' }).id, { client: new CourseStubClient() });
  assert.equal(run.status, 'done', run.detail ?? '');
  const agents = (database().prepare('SELECT DISTINCT agent FROM model_usage WHERE run_id = ?').all(run.id) as Array<{ agent: string }>).map(row => row.agent);
  assert.deepEqual(agents, ['single_agent']);
  assert.equal(listPatterns(workspaceId, projectId).length, 1);
});

test('with no feedback for this campaign the brief is empty and says so', async (t) => {
  const { second } = setup(t);
  const run = await processRun(second.workspaceId, enqueueRun(second.workspaceId, second.projectId, { kind: 'consolidate', configuration: 'team' }).id, { client: new CourseStubClient() });
  const [result] = briefsForRun(second.workspaceId, run.id);
  assert.equal(result.content.emptyReason, 'No feedback exists for this campaign yet.');
  assert.equal(result.content.requestedRevisions.length, 0);
});

test('model calls with reported tokens are summed; failed calls are recorded as unavailable', async (t) => {
  const { workspaceId, projectId, current } = setup(t);
  let calls = 0;
  const client: AgentModelClient = {
    model: 'scripted',
    async createMessage(input) {
      calls += 1;
      if (calls === 1) throw new Error('provider timeout');
      return input.tools.some(item => item.name === 'finishReview') ? { ...noFindings, usage: { input_tokens: 100, output_tokens: 10 } } : brief([{ change: 'Venue', commentIds: [current[2].id] }]);
    },
  };
  const failed = await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'team' }).id, { client });
  assert.equal(failed.status, 'failed');
  const ok = await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'team' }).id, { client });
  const totals = usageTotals({ runIds: [failed.id, ok.id] });
  assert.equal(totals.errors, 1);
  assert.equal(totals.inputTokens, 100);
  assert.equal(totals.unavailableCalls, 2, 'the failed call and the call without usage');
});

test('the agents that write invitations read the passed brief, and only live open points stay off-limits', async (t) => {
  const { workspaceId, projectId, current } = setup(t);
  const [maya, leo] = current;
  for (const role of ['campaign', 'partnerships'] as const) assert.ok(getRoleDefinition(role).tools.some(item => item.name === 'readRevisionBrief'), `${role} can read the brief`);

  const before = revisionBriefHandoff(workspaceId, projectId);
  assert.equal(before.available, false);
  assert.match(before.note, /No revision brief has passed review/);

  const run = await processRun(workspaceId, enqueueRun(workspaceId, projectId, { kind: 'consolidate', configuration: 'team' }).id, { client: new CourseStubClient() });
  const [written] = briefsForRun(workspaceId, run.id);
  assert.equal(written.outputStatus, 'PASSED');
  const handoff = revisionBriefHandoff(workspaceId, projectId);
  assert.equal(handoff.available, true);
  assert.equal(handoff.briefId, written.id);
  assert.equal(handoff.apply.length, written.content.requestedRevisions.length);
  assert.equal(handoff.newerFeedback, false);
  assert.ok(handoff.costs.every(cost => cost.status === 'known' || cost.amount === null), 'unknown costs carry no amount');

  const conflict = raiseConflict(workspaceId, { projectId, commentIds: [maya.id, leo.id], summary: 'Shorten or keep the intro', raisedBy: 'workflow_agent' });
  assert.deepEqual(revisionBriefHandoff(workspaceId, projectId).doNotDecide, ['Open conflict: Shorten or keep the intro']);
  resolveConflict(workspaceId, conflict.id, { resolution: 'Go with Leo: keep the long intro.', resolvedBy: 'guest:user_1' });
  const settled = revisionBriefHandoff(workspaceId, projectId);
  assert.deepEqual(settled.doNotDecide, [], 'settled after the brief was written, so no longer off-limits');
  assert.deepEqual(settled.settled, ['Shorten or keep the intro → Go with Leo: keep the long intro.']);

  const later = addSource(workspaceId, { projectId, kind: 'note', title: 'Late note', content: 'Add the parking info.', addedBy: 'u' }, '2999-01-01T00:00:00.000Z').source;
  addComment(workspaceId, { projectId, sourceRecordId: later.id, body: 'Add the parking info.', author: 'Jo', authorKind: 'human', reviewRound: '2', draftLabel: 'invite v2', campaignLabel: null }, '2999-01-01T00:00:00.000Z');
  const stale = revisionBriefHandoff(workspaceId, projectId);
  assert.equal(stale.newerFeedback, true);
  assert.match(stale.note, /new brief may be needed/);
});
