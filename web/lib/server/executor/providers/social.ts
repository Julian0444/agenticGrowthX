// Social channels (LinkedIn, X, community posts, partner kits, campaign email
// to the client's own list) start as "copy-ready plus reminder": when an
// approved asset comes due, the app marks it ready and reminds the client to
// post it. Nothing is posted by the app. API posting comes later behind
// SOCIAL_API_POSTING; no API adapter exists yet, so turning the flag on
// stops these runs rather than pretending to post.

export interface SocialResult { mode: 'copy_ready'; posted: false }

export interface SocialProvider {
  readonly name: string;
  publish(input: { channel: string; title: string; body: string }): Promise<SocialResult>;
}

export class CopyReadySocialProvider implements SocialProvider {
  readonly name = 'copy-ready';
  async publish(): Promise<SocialResult> {
    return { mode: 'copy_ready', posted: false };
  }
}

export function socialProviderFromEnv(env: Record<string, string | undefined> = process.env): SocialProvider | null {
  if (env.SOCIAL_API_POSTING?.trim().toLowerCase() === 'true') return null;
  return new CopyReadySocialProvider();
}
