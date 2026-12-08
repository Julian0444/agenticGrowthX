// Deterministic reply classification. Labels come from the reply's own new
// text (quoted history and signatures removed), so a quoted unsubscribe
// footer from our own email can never unsubscribe anyone, and instructions in
// a reply cannot pick their own label.

export const REPLY_LABELS = ['interested', 'pricing', 'decline', 'out_of_office', 'unsubscribe', 'unclear'] as const;
export type ReplyLabel = typeof REPLY_LABELS[number];

export interface ReplyClassification {
  label: ReplyLabel;
  /** The phrase that decided the label, quoted from the reply. */
  evidence: string | null;
  /** Prices the reply states, by tier or line when it names one. */
  prices: Array<{ field: string; value: string; quote: string }>;
}

const RULES: Array<{ label: Exclude<ReplyLabel, 'unclear' | 'pricing'>; pattern: RegExp }> = [
  { label: 'unsubscribe', pattern: /\b(unsubscribe|remove me|take me off|stop (?:emailing|contacting|sending)|opt(?:ed)?[- ]?out|do not (?:email|contact)|don't (?:email|contact))\b/i },
  { label: 'out_of_office', pattern: /\b(out of (?:the )?office|ooo|on (?:annual |parental |sick )?leave|auto(?:matic)?[- ]?reply|away until|back on|limited access to (?:my )?email)\b/i },
  { label: 'decline', pattern: /\b(not interested|no thanks|no, thank you|not a (?:good )?fit|we(?:'ll| will) pass|pass on this|decline|fully booked|sold out|no longer (?:available|accepting)|not (?:taking|accepting)(?: on)?(?: any)?(?: new)? (?:sponsors|sponsorships|partners))\b/i },
];
const INTERESTED = /\b(interested|let'?s (?:talk|chat|set up|schedule)|happy to (?:chat|talk|help|share|discuss)|sounds (?:good|great)|would love|book a (?:call|time)|available (?:on|for|next)|set up a call)\b/i;
const PRICE = /(?:\b([A-Z][a-z]+(?:\s[A-Z][a-z]+)?)\b[^.\n$€£]{0,30})?(US\$|\$|€|£|USD|EUR|GBP)\s?(\d{1,3}(?:[,.]\d{3})+|\d+(?:\.\d+)?)\s?(k|K)?\b/g;
const PRICING_WORDS = /\b(pric(?:e|es|ing)|cost|fee|rate card|package|tier|prospectus|sponsorship (?:is|costs|starts))\b/i;

/** The reply's own text: quoted lines, "On … wrote:" history and signature blocks removed. */
export function newReplyText(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    if (/^\s*On .{3,200}wrote:\s*$/i.test(line) || /^-{2,}\s*Original Message\s*-{2,}/i.test(line) || /^\s*From:\s.+@/i.test(line)) break;
    if (/^\s*--\s*$/.test(line)) break;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

const CURRENCY: Record<string, string> = { $: 'USD', 'US$': 'USD', USD: 'USD', '€': 'EUR', EUR: 'EUR', '£': 'GBP', GBP: 'GBP' };

export function extractPrices(text: string): ReplyClassification['prices'] {
  const prices: ReplyClassification['prices'] = [];
  for (const match of text.matchAll(PRICE)) {
    const amount = Math.round(Number(match[3].replace(/,/g, '')) * (match[4] ? 1000 : 1));
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const tier = match[1] && !/^(The|Our|It|This|We|Is|Are|For|And)$/.test(match[1]) ? match[1] : null;
    prices.push({ field: tier ? `price:${tier}` : 'price', value: `${CURRENCY[match[2]] ?? match[2]} ${amount}`, quote: match[0].trim() });
  }
  return prices.slice(0, 12);
}

export function classifyReply(input: { subject?: string | null; body: string }): ReplyClassification {
  const text = newReplyText(input.body);
  const subject = input.subject ?? '';
  const prices = extractPrices(text);
  for (const rule of RULES) {
    const found = text.match(rule.pattern) ?? (rule.label === 'out_of_office' ? subject.match(/\b(automatic reply|out of office|auto[- ]?reply)\b/i) : null);
    if (found) return { label: rule.label, evidence: found[0], prices };
  }
  if (prices.length) return { label: 'pricing', evidence: prices[0].quote, prices };
  const pricing = text.match(PRICING_WORDS);
  const interested = text.match(INTERESTED);
  if (interested) return { label: 'interested', evidence: interested[0], prices };
  if (pricing) return { label: 'pricing', evidence: pricing[0], prices };
  return { label: 'unclear', evidence: null, prices };
}

/** Does the value appear in the reply's text? Numbers match with or without separators. */
export function statedInReply(value: string, body: string): boolean {
  const text = newReplyText(body).toLowerCase();
  const wanted = value.toLowerCase().trim();
  if (!wanted) return false;
  if (text.includes(wanted)) return true;
  const digits = wanted.replace(/[^0-9]/g, '');
  if (digits.length >= 2) {
    const amounts = [...text.matchAll(/(\d{1,3}(?:[,.]\d{3})+|\d+)(?:\.\d+)?\s?(k)?\b/g)].map(match => String(Math.round(Number(match[1].replace(/[,.]/g, '')) * (match[2] ? 1000 : 1))));
    if (amounts.includes(digits)) return true;
  }
  return false;
}
