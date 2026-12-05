// Course mode: the CS 486/686 version of GrowthX keeps sending messages,
// publishing and payments out of scope (see docs/course/proposal.md). It is on
// unless GROWTHX_COURSE_MODE is exactly "false", so a fresh checkout, CI and
// the class demo can never reach a real inbox or calendar, whatever keys or
// connected mailboxes are present. Approvals still run end to end; the
// executor just records every action as simulated.

export type Env = Record<string, string | undefined>;

export function courseModeEnabled(env: Env = process.env): boolean {
  return env.GROWTHX_COURSE_MODE?.trim().toLowerCase() !== 'false';
}

export const COURSE_MODE_NOTICE = 'Course mode: approved actions are simulated. Nothing is sent or published.';
