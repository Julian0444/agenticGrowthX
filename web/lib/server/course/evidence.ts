import type { PatternExample } from '../../contracts/course';
import type { FeedbackComment } from '../../contracts/materials';

// Deterministic evidence rules for a proposed repeated task. Two examples are a
// minimum, not proof. Independence is counted on one basis only: distinct
// earlier campaigns, or else distinct review rounds of one campaign. Each
// comment counts once, and duplicates within one round count as one example.

export const MIN_INDEPENDENT_EXAMPLES = 2;
export const AUTOMATION_TYPE = 'feedback_consolidation';

const normalise = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();

export interface EvidenceVerdict {
  status: 'proposable' | 'insufficient_evidence';
  basis: 'campaign' | 'review_round' | null;
  independentCount: number;
  reason: string;
  examples: PatternExample[];
  invalid: string[];
}

export function judgeEvidence(proposed: Array<{ commentId: string; excerpt: string }>, comments: FeedbackComment[], automationType: string): EvidenceVerdict {
  const byId = new Map(comments.map(comment => [comment.id, comment]));
  const invalid: string[] = [];
  const examples: PatternExample[] = [];
  const seen = new Set<string>();
  for (const item of proposed) {
    const comment = byId.get(item.commentId);
    if (!comment) { invalid.push(`Comment ${item.commentId} does not exist in this project.`); continue; }
    if (!item.excerpt.trim() || !normalise(comment.body).includes(normalise(item.excerpt))) { invalid.push(`The excerpt for ${item.commentId} is not in that comment.`); continue; }
    if (seen.has(comment.id)) continue;
    seen.add(comment.id);
    examples.push({ commentId: comment.id, excerpt: item.excerpt.trim(), campaignLabel: comment.campaignLabel, reviewRound: comment.reviewRound });
  }
  if (automationType !== AUTOMATION_TYPE) {
    return { status: 'insufficient_evidence', basis: null, independentCount: 0, reason: `Only the ${AUTOMATION_TYPE} automation is supported.`, examples, invalid };
  }
  const campaigns = new Set(examples.map(example => example.campaignLabel ?? '(this campaign)'));
  if (campaigns.size >= MIN_INDEPENDENT_EXAMPLES) {
    return { status: 'proposable', basis: 'campaign', independentCount: campaigns.size, reason: `Seen in ${campaigns.size} separate campaigns.`, examples, invalid };
  }
  const rounds = new Set(examples.map(example => `${example.campaignLabel ?? ''}::${example.reviewRound}`));
  if (rounds.size >= MIN_INDEPENDENT_EXAMPLES) {
    return { status: 'proposable', basis: 'review_round', independentCount: rounds.size, reason: `Seen in ${rounds.size} separate review rounds of one campaign.`, examples, invalid };
  }
  const best = Math.max(campaigns.size, rounds.size, 0);
  return {
    status: 'insufficient_evidence', basis: null, independentCount: examples.length ? best : 0,
    reason: `Needs at least ${MIN_INDEPENDENT_EXAMPLES} independent examples (separate campaigns or separate review rounds); found ${examples.length ? best : 0}. The suggestion stays unconfirmed.`,
    examples, invalid,
  };
}
