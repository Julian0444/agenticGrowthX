# Review guide: the guided studio, organizer replies and Promote (Dec 2026)

This guide is for teammates, and their coding agents, reviewing the `josh/dev` work built for the Dec 8 class demo. It covers what changed, where it lives, the safety rules it keeps, and how to check it. To present it, follow [`demo-script.md`](demo-script.md).

## What a user sees now

The home page (`/`) is a guided **studio**: six steps, one "Next for you" card, and the agent team with a live feed. The old research screen is at `/classic`.

| Step | Project stage | What happens |
| --- | --- | --- |
| 1 Brief | intake | The user fills in a short form. Noa checks the brief. |
| 2 Find events | discover | Atlas searches the live web. Every event links to its source. |
| 3 Rank | qualify | Atlas scores fit 0–100. A price counts only when the organizer states it. |
| 4 Reach out | engage | June finds a role inbox and drafts an email. It waits for approval. In course mode a simulated reply can be triggered after the send. |
| 5 Feedback → brief | build | Reviewer CSVs become one checked revision brief (Workflow and Review agents). People settle the conflicts. |
| 6 Promote | promote → learn | Ari plans the promotion and drafts dated posts. Every post waits for approval. Once all are decided the project moves to Learn on its own and Noa writes the report. |

All six steps were run end to end on the live model (Claude Sonnet, direct Anthropic API) on Dec 8, 2026.

## Where the code is

| Area | Files |
| --- | --- |
| Studio UI | `web/components/studio/studio.tsx`, `studio-steps.tsx`, `studio.css` |
| Step and "Next for you" logic (pure) | `web/lib/studio/journey.ts`, tested in `web/tests/studio-journey.test.ts` |
| Demo reset (pauses this browser's workspace and starts an empty one) | `web/app/api/demo/reset/route.ts`, `stopWorkspaceWork()` in `web/lib/server/workspace/repository.ts`, `web/tests/demo-reset.test.ts` |
| Simulated organizer replies | `web/lib/server/outreach/demo-replies.ts`, `web/app/api/demo/reply/route.ts` |
| Thread view for the studio | `projectThreads()` in `web/lib/server/outreach/inbox.ts`, `web/app/api/projects/[id]/threads/route.ts`, `ThreadView` in `web/lib/contracts/outreach.ts` |
| Price stated in a reply → rescore | `statedAmount()` and `statedCostsForOpportunity()` in `inbox.ts`; `rescoreAfterStatedPrice()` in `web/lib/server/agents/runtime.ts` |
| Promote exit criterion | `campaign_launched` in `web/lib/server/pipeline/playbooks.ts`; `ProjectState.campaigns` in `web/lib/contracts/project.ts` |
| Scoring for web-found events | `web/lib/server/pipeline/scoring.ts` |
| Agent robustness | `runtime.ts` (fills harmless missing fields, retries a cut-off answer, reminds the model to call `completeTask`); per-role tool limits in `web/lib/server/agents/roles.ts`; output limit in `web/lib/server/agents/model-client.ts` |
| Demo tools | `web/scripts/demo-tools.ts` (`pnpm demo snapshot save|restore|list`, `pnpm demo reply <kind>`) |

## Behavior changes to review

- **A reply always goes to Partnerships.** In any stage, an inbound email wakes June, not only in Engage. Other wake-ups still fall back to the Lead when the stage does not allow the role.
- **Stated prices.** When June saves a price term from a reply, it becomes a cost line with status `stated`, never `confirmed`. The event is rescored against the budget, and the feed says "Stated in a reply, not confirmed." Nothing else in a reply is trusted: replies are shown to agents as untrusted text.
- **`campaign_launched` is real now.** It is met when a campaign that isn't cancelled has assets, none is still a draft or waiting for approval, and at least one is approved or done. Before, it was never met and `pnpm demo learn` had to skip the stage.
- **Approvals in a burst wake the Lead once.** If a Lead task is already queued for the project, an `approval_decided` trigger is logged as `ignored` and points at that task.
- **Engage needs a real recipient.** `outreach_prepared` counts only drafts with a `to` address. More role inboxes (sales@, secretary@, organizers@, and similar) count as role contacts.
- **Direct Anthropic output limit.** The default is now 8,000 tokens (cap 16,000), up from 1,400. A Lead decision with several tasks used to be cut off.

## Safety rules kept

- **Agents never hold send, publish or pay credentials.** Every email and post is an approval request. The simulated-reply route needs both `EVENT_GTM_DEMO_ENABLED=true` and course mode (`GROWTHX_COURSE_MODE` not `false`). The reset route needs demo mode. It pauses the caller's own workspace and ends that session; nothing is deleted from the database.
- **Simulated replies are only offered** for an outbound message that was sent with `simulated = 1`, so they can't be attached to a real thread.
- **Unknown stays unknown.** A price is never filled in from a guess. The rescore runs only on an amount found in the organizer's own reply.
- **The research catalog stays read-only.** Nothing here writes to `dataset.sqlite`.

## How to check it

From `web/`:

```sh
corepack pnpm typecheck && corepack pnpm lint && corepack pnpm test
corepack pnpm build && corepack pnpm build:cloudflare
```

Browser checks need a server and worker running on the same scratch database with the stub model:

```sh
export EVENT_GTM_WORKSPACE_PATH=/tmp/growthx-check.sqlite AGENT_MODEL_PROVIDER=stub EVENT_GTM_DEMO_ENABLED=true EMAIL_PROVIDER=fake
npx next start -p 3023 &      # after corepack pnpm build
node --import tsx scripts/run-agent-worker.ts &
EVENT_GTM_BASE_URL=http://localhost:3023 corepack pnpm test:browser
```

Results at the last commit (Dec 8, 2026):
- typecheck, lint, `build` and `build:cloudflare` pass;
- 293 of 294 Node tests pass;
- all 6 browser checks pass.

**Known failure:** `scheduler.test.ts`, "a changed date wakes the Lead on dependent projects…", fails at the earlier commit `7b85522` too. It expects 2 discovery sweeps on the test's fixed date 2026-12-08 and gets 0. That date is the day this was written, so the test probably mixes its fixed clock with the real one somewhere. It is unrelated to this branch and is left for a separate fix.

## Not done yet

- Apply the revision brief to an existing email, with a before/after view. Today June and Ari read the brief before drafting; old drafts are not rewritten.
- Real email, Luma and social posting stay simulated in course mode. See [`real-email.md`](real-email.md).
- The live model sometimes needs a second try: the runtime retries, and the feed shows each attempt.
