import type { AgentModelClient, AnthropicContentBlock, AnthropicMessage, AnthropicResponse, AnthropicTool } from '../agents/model-client';

// A deterministic stand-in for the course agents (AGENT_MODEL_PROVIDER=stub),
// for tests, CI and an offline demo. It does no reasoning: it proposes the
// first comments it sees from separate campaigns, lists every uncontested
// comment of this campaign as a change, marks every cost unknown and reports
// no extra review findings. Every text says it came from the stub, and it
// reports no token usage. Mechanics checks only; never an evaluation result.

export const COURSE_STUB_MODEL = 'stub/course-agents';

interface StubComment { id: string; campaign: string; round: string; comment: string }
interface StubData { comments?: StubComment[]; thisCampaignComments?: StubComment[]; feedbackHistory?: StubComment[]; openConflicts?: Array<{ commentIds: string[] }> }

function data(messages: AnthropicMessage[]): StubData {
  const first = messages[0]?.content;
  const text = typeof first === 'string' ? first : '';
  const match = text.match(/<data>\n([\s\S]*)\n<\/data>/);
  if (!match) return {};
  try { return JSON.parse(match[1]) as StubData; } catch { return {}; }
}

const called = (messages: AnthropicMessage[], name: string) => messages.some(message => message.role === 'assistant' && Array.isArray(message.content)
  && (message.content as AnthropicContentBlock[]).some(block => block.type === 'tool_use' && (block as { name?: string }).name === name));

const toolCall = (name: string, input: Record<string, unknown>): AnthropicResponse => ({
  id: `stub_${Math.random().toString(36).slice(2)}`, type: 'message', role: 'assistant', model: COURSE_STUB_MODEL,
  content: [{ type: 'tool_use', id: `stub-${name}-${Math.random().toString(36).slice(2, 8)}`, name, input }], stop_reason: 'tool_use',
});

function pattern(comments: StubComment[]): Record<string, unknown> | null {
  const byCampaign = new Map<string, StubComment>();
  for (const comment of comments) if (!byCampaign.has(comment.campaign)) byCampaign.set(comment.campaign, comment);
  const picked = [...byCampaign.values()].slice(0, 3);
  if (picked.length < 2) return null;
  return {
    taskType: 'consolidate review feedback', intent: 'Stub model: the team collects reviewer comments into one list of changes after each review round.',
    automationType: 'feedback_consolidation',
    instructionText: 'Stub model instruction: after each review round, combine duplicate comments into one revision brief, cite each comment, and flag disagreements for the team.',
    examples: picked.map(comment => ({ commentId: comment.id, excerpt: comment.comment.slice(0, 40) })),
  };
}

export class CourseStubClient implements AgentModelClient {
  readonly model = COURSE_STUB_MODEL;

  async createMessage(input: { system: string; messages: AnthropicMessage[]; tools: AnthropicTool[] }): Promise<AnthropicResponse> {
    const names = new Set(input.tools.map(item => item.name));
    const context = data(input.messages);
    if (names.has('finishReview')) return toolCall('finishReview', { verdict: 'Stub model: no review was done; only the automated checks apply.' });
    if (names.has('proposePattern') && !called(input.messages, 'proposePattern')) {
      const proposal = pattern(context.comments ?? context.feedbackHistory ?? []);
      if (proposal) return toolCall('proposePattern', proposal);
    }
    if (names.has('finishAnalysis')) return toolCall('finishAnalysis', { summary: 'Stub model: proposed the first comments from separate campaigns; no analysis was done.' });
    const conflicted = new Set((context.openConflicts ?? []).flatMap(item => item.commentIds));
    const current = (context.thisCampaignComments ?? []).filter(comment => !conflicted.has(comment.id));
    return toolCall('submitRevisionBrief', {
      groups: current.length ? [{ theme: 'Stub model: all uncontested comments', commentIds: current.map(comment => comment.id) }] : [],
      requestedRevisions: current.map(comment => ({ change: `Stub model: address "${comment.comment.slice(0, 120)}"`, priority: 'medium', commentIds: [comment.id] })),
      checklist: current.map(comment => ({ item: `Stub model: check round ${comment.round} comment`, commentIds: [comment.id] })),
      costs: [],
    });
  }
}
