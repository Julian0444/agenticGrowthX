# Pipeline milestones for Claude Code

Implementation plan for [`multi-agent-pipeline.md`](multi-agent-pipeline.md). Each milestone is sized for one Claude Code session and ends in a single PR. Work through them in order. A milestone counts as done only when its acceptance checks pass.

## How to run each milestone

Paste this into Claude Code, replacing `<ID>`:

```text
Read AGENTS.md, docs/multi-agent-pipeline.md and docs/pipeline-milestones.md.
Implement milestone <ID> only. Follow its "Files" and "Steps", and do not start the next milestone.
Before finishing, run the milestone's verification commands from web/ and fix any failures.
Summarize what changed, what was verified, and anything left open.
```

## Rules for every milestone

- Follow `AGENTS.md`: TypeScript with two-space indentation, single quotes and semicolons. Name files in kebab-case, use `@/` imports, and keep database access in `web/lib/server/`. Put contracts in `web/lib/contracts/`.
- Tests use `node:test` and `node:assert/strict` in `web/tests/*.test.ts`. Test models through the controlled model adapter, never by calling a live provider.
- The research catalog stays read-only. New data goes in the workspace database through numbered migrations.
- Agents never hold send, publish or payment credentials. Any action that leaves the app goes through `approval_requests` and the executor.
- Write timeline text so it tells the truth: never say something was sent, booked or published unless an execution record confirms it.
- **Default verification** (run from `web/`):

  ```sh
  pnpm typecheck && pnpm lint && pnpm test && pnpm build
  ```

  Also run `pnpm build:cloudflare` whenever `web/cloudflare/` or shared runtime code changes.

---

## Phase 0: Stabilize

### M0.1: Get the baseline green

- **Goal:** start from a clean state.
- **Files:** `web/components/map-first-workspace.tsx`, `web/components/onboarding.tsx`, `web/.env.example`
- **Steps:**
  1. Restore the catalog (`gunzip -k …dataset.sqlite.gz`).
  2. Fix the two existing lint errors.
  3. Document every environment variable the code reads in `.env.example`, without real values.
- **Acceptance:** default verification passes with zero lint errors.

### M0.2: Remove demo-specific text from the prompts

- **Goal:** prompts describe how a role behaves, not a specific demo scenario.
- **Files:**
  - `web/lib/server/agents/roles.ts`
  - new `web/lib/server/agents/fixtures/demo-scenarios.ts`
  - `web/tests/agent-runtime.test.ts`
- **Steps:**
  1. Move the "$5,000 sponsorship vs $2,000 budget" instructions out of the Lead prompt and into a fixture used only by the prepared demo and tests.
  2. Replace them with a general rule: "When a known cost exceeds the budget, mark it over budget and propose alternatives; keep unknown costs unknown."
- **Acceptance:** existing tests pass, and a new test confirms the over-budget replan still works with different amounts ($8k vs $3k).

### M0.3: Run on one runtime

- **Goal:** Node and Cloudflare share the same task-handling code.
- **Files:**
  - new `web/lib/server/pipeline/task-host.ts`
  - `web/cloudflare/worker.ts`
  - `web/scripts/run-agent-worker.ts`
  - the `app/api/*` routes that duplicate worker logic
- **Steps:**
  1. Extract the shared "claim → dispatch → after-effects (cover, preview)" logic into `task-host.ts`.
  2. Make both hosts call it.
  3. Make cover generation an injectable dependency, so Node can stub it.
- **Acceptance:**
  - Both hosts import the same function.
  - A test runs a Producer task through `task-host` with a stubbed cover generator.
  - `pnpm build:cloudflare` passes.

### M0.4: Users and memberships

- **Goal:** replace the single demo workspace with real tenants.
- **Files:**
  - new migration `web/lib/server/workspace/migrations/003_users.ts`
  - `repository.ts`, `session.ts`, `web/cloudflare/worker.ts`
- **Steps:**
  1. Add `users` and `workspace_members` tables.
  2. Replace `getDemoWorkspaceId()` calls with resolving the workspace from the session.
  3. Keep the prepared demo as a seeded workspace.
  4. Use email magic links for login, or a signed email identifier labeled as demo login if no email provider is set up.
- **Acceptance:** a test shows that user A cannot read user B's workspace snapshot, runs or drafts (404).

---

## Phase 1: Projects and playbooks

### M1.1: Project and playbook schema and contracts

- **Files:**
  - new migration `004_projects.ts`
  - new `web/lib/contracts/project.ts`
  - `repository.ts`
- **Steps:**
  1. Add a `projects` table: `id`, `workspace_id`, `playbook_id`, `stage`, `goal`, `budget_json`, `status` and timestamps.
  2. Add a `playbooks` table: `id`, `kind` (`sponsor` | `host`), `version`, `stages_json`.
  3. Add a `project_id` column to `runs` and `tasks` (nullable for older rows).
  4. Add repository functions: `createProject`, `readProject`, `advanceStage` (checks exit criteria), `listProjects`.
- **Acceptance:** tests cover creating a project, valid and invalid stage moves, and workspace isolation.

### M1.2: Seed the sponsor and host playbooks

- **Files:**
  - new `web/lib/server/pipeline/playbooks.ts`
  - `web/tests/playbooks.test.ts`
- **Steps:** define the two playbooks from §3.2 of the design doc. Each stage lists:
  - `allowedRoles`
  - `limits`: `maxTasks`, `maxScoutPasses`, `maxParallel`
  - `exitCriteria`: pure functions over the project state
- **Acceptance:** a unit test for every exit criterion, plus snapshot tests of the stage order.

### M1.3: Stage-aware limits and parallel tasks for the Lead

- **Files:** `web/lib/server/agents/runtime.ts`, `roles.ts`, `repository.ts`
- **Steps:**
  1. Replace the global `MAX_TOTAL_RUN_TASKS`, `MAX_DERIVED_TASKS` and "one Scout pass per run" with the current stage's limits from the playbook. Use today's values only when a task has no project.
  2. Let the Lead stage up to `maxParallel` tasks in one decision.
  3. Add Lead tools `readProject`, `advanceStage` and `askUser`. `askUser` sets the task to `waiting_input` and shows the question in the timeline.
- **Acceptance:**
  - Existing runtime tests still pass.
  - New tests: the Lead fans out 3 tasks, a disallowed role is rejected for the current stage, and `advanceStage` fails when exit criteria aren't met.

### M1.4: Triggers

- **Files:**
  - new `web/lib/server/pipeline/triggers.ts`
  - `repository.ts`
  - `app/api/inbound/reply/route.ts`
  - `worker.ts`
- **Steps:**
  1. Add a `triggers` table: `kind`, `project_id`, `payload`, `dedupe_key UNIQUE`, `processed_at`.
  2. Add `fireTrigger()`, which creates a Lead task for the project.
  3. Rework `recordInboundReply` to use it.
  4. Support the kinds `inbound_email`, `schedule`, `claim_changed`, `approval_decided` and `user_message`.
- **Acceptance:** firing the same trigger twice creates only one task, and a trigger on a finished project is ignored and logged.

### M1.5: Projects UI

- **Files:**
  - new `web/components/projects/project-list.tsx` and `project-stage-bar.tsx`
  - `taste-workspace.tsx`
  - API routes `app/api/projects/*`
- **Steps:**
  1. Build a "New project" flow: pick sponsor or host, then goal and budget.
  2. Show a stage bar with exit-criteria progress.
  3. Filter the existing timeline by project.
- **Acceptance:** `pnpm test:browser` covers creating a sponsor project and seeing it reach Discover (using the stub model).

---

## Phase 2: Web Scout and Qualifier

### M2.1: Source registry and the discovered-events store

- **Files:**
  - migration `005_discovery.ts`
  - new `web/lib/server/discovery/sources.ts`
  - `web/lib/contracts/discovery.ts`
- **Steps:**
  1. Add tables:
     - `sources`: domain, method, ToS note, rate limit, last crawl
     - `discovered_events`
     - `claims`: `subject_type`, `subject_id`, `field`, `value`, `status`, `source_url`, `observed_at`
  2. Seed the registry with known-allowed sources from the research (`event-gtm-2026-09-28/batches/platform-access.json`). Mark Partiful as `blocked` and Eventbrite search as `unavailable`.
- **Acceptance:** tests show that a blocked domain is refused and that claims require a source URL.

### M2.2: Hardened fetch, render and search tools

- **Files:**
  - new `web/lib/server/discovery/fetch.ts`, which moves `fetchCatalogSource`'s safety logic out of `runtime.ts`
  - `search-client.ts`
  - `render-client.ts`
- **Steps:**
  1. Move the safe-fetch code (HTTPS only, public-IP check, size and time limits, same-host redirects) into a shared module, and have the Catalog Scout use it.
  2. Add `webSearch` behind a provider interface. The first adapter is set by environment, for example `SEARCH_PROVIDER=brave|tavily|exa`.
  3. Add a `renderPage` interface backed by Cloudflare Browser Rendering, with a Playwright fallback for local runs.
  4. Count calls against per-project budgets.
- **Acceptance:** the existing SSRF tests pass against the new module, and new tests cover budget exhaustion and a blocked host.

### M2.3: Web Scout agent

- **Files:** `roles.ts` (new role `web_scout`), `runtime.ts` tool handlers, `WorkspaceAgentRole` in `agent-workspace.ts`
- **Steps:**
  1. Add the tools `webSearch`, `fetchPage`, `renderPage`, `readFeed`, `extractEvent` and `upsertDiscoveredEvent`.
  2. `extractEvent` returns the fixed schema from §5 of the design doc. Every field becomes a claim with status and source.
  3. Merge duplicates against catalog edition IDs and against existing discovered events (title + date + city fuzzy match).
- **Acceptance:** with recorded HTML pages in `web/tests/fixtures/pages/`:
  - correct extraction
  - a duplicate merges instead of being inserted twice
  - a conflicting date from two sources produces a `conflicting` claim
  - fetched page text containing instructions has no effect (prompt-injection fixture)

### M2.4: Scheduled discovery and freshness checks

- **Files:**
  - new `web/lib/server/discovery/scheduler.ts`
  - `web/cloudflare/worker.ts` (Cron and Queues bindings)
  - `wrangler` config
  - `run-agent-worker.ts` (local interval)
- **Steps:**
  1. A cron sweep builds queries from each active project's ICP and queues Web Scout tasks.
  2. Re-verify events more often as they get closer: weekly, then every 3 days within 30 days, then daily within 7 days.
  3. A changed date or venue fires `claim_changed` on the projects that depend on it.
- **Acceptance:** with fake clocks, tests cover sweep scheduling, the freshness intervals, and a date change waking the Lead.

### M2.5: Qualifier agent

- **Files:**
  - `roles.ts` (role `qualifier`)
  - new `web/lib/server/pipeline/scoring.ts`
  - reuse `web/lib/recommendations/score-utils.ts`
- **Steps:**
  1. Add the tools `getEventEvidence`, `readSponsorHistory` (from catalog sponsor roles), `compareOpportunities` and `scoreFit`.
  2. `scoreFit` is deterministic code (ICP overlap, geography, date window, known cost vs budget). The model writes the reasons and picks the action.
  3. Fit stays a 0–100 relative score. It is never presented as ROI.
- **Acceptance:**
  - Unit tests for scoring.
  - An agent test shows that a known cost over budget lowers the rank and an unknown cost stays unknown.
  - The Discover → Qualify → Engage exit criteria work end to end with the stub model.

### M2.6: Map and list show discovered events

- **Files:** `web/components/events/*`, `web/lib/map/event-points.ts`, `/api/events` routes
- **Steps:**
  1. Merge catalog and discovered events in the list and map, with the source shown.
  2. Use the existing state colors.
  3. Don't invent coordinates: online events stay in the list only, and city-level locations are labeled approximate.
- **Acceptance:** browser smoke test plus a unit test for point generation from discovered events.

---

## Phase 3: Prospector, Outreach and the Executor

### M3.1: Contacts and threads schema

- **Files:** migration `006_outreach.ts`, `web/lib/contracts/outreach.ts`, `repository.ts`
- **Steps:**
  1. Add tables:
     - `contacts`, `contact_channels`: verified flag, consent basis, source URL
     - `outreach_threads`
     - `messages`: `provider_message_id UNIQUE`, `direction`, `simulated`
     - `suppression_list`: unsubscribes and bounces
- **Acceptance:** isolation tests, and a test that a suppressed address can never be attached to a new outbound message.

### M3.2: Prospector agent

- **Files:**
  - `roles.ts` (role `prospector`)
  - runtime handlers
  - new `web/lib/server/outreach/enrichment-client.ts` (provider interface, stub by default)
- **Steps:**
  1. Add the tools `webSearch`, `fetchPage`, `findOrgContacts` and `saveContact`.
  2. Prefer role inboxes (sponsors@, partnerships@) found on official pages.
  3. Every contact needs a source URL and a consent basis.
- **Acceptance:** a contact without a source is rejected, and a test confirms role inboxes rank above personal guesses.

### M3.3: Approval requests and the Executor

- **Files:**
  - migration `007_approvals.ts`
  - new `web/lib/server/executor/` (`executor.ts`, `providers/email.ts`, `providers/fake.ts`)
  - `app/api/approvals/[id]/decision/route.ts`
- **Steps:**
  1. Add `approval_requests`: `kind`, `payload_json`, `payload_hash`, `recipient`, `channel`, `account`, `cost`, `expires_at`, `status`, `decided_by`.
  2. Add `executions` with `approval_id UNIQUE`.
  3. The executor runs a request only when its status is approved, it hasn't expired, and the hash of the stored payload still matches.
  4. Agent code paths must not be able to import provider credentials. Enforce this with a lint rule or an import-boundary test.
- **Acceptance:**
  - A changed payload after approval is refused.
  - Executing twice is a no-op.
  - An expired approval is refused.
  - An import-boundary test fails if `agents/` imports `executor/providers`.

### M3.4: Outreach and Inbox agent (Partnerships upgrade)

- **Files:** `roles.ts` (extend `partnerships`), runtime handlers, timeline copy
- **Steps:**
  1. Add the tools `draftOutreach`, `scheduleSequence`, `requestApproval`, `readThread`, `classifyReply` and `saveTerms`.
  2. Every send becomes an approval request.
  3. `classifyReply` labels replies as interested, pricing, decline, out-of-office or unsubscribe. An unsubscribe goes on the suppression list automatically.
- **Acceptance:** agent tests cover a 3-step sequence becoming 3 approval requests, a reply with pricing replanning the project, and an unsubscribe suppressing the contact.

### M3.5: Real email in and out

- **Files:**
  - `executor/providers/gmail.ts` and/or `graph.ts`, plus a Resend or Postmark fallback
  - `app/api/inbound/email/route.ts`
  - OAuth routes
- **Steps:**
  1. OAuth so emails are sent from the client's own mailbox.
  2. An inbound webhook or polling writes `messages` (deduplicated on provider ID) and fires `inbound_email`.
  3. Add the unsubscribe footer and link handler.
  4. Enforce per-workspace daily send caps.
- **Acceptance:**
  - An integration test with the fake provider, and a webhook signature test.
  - A manual check: one approved email to a team-controlled inbox, and the real reply replans the project.
  - Record the results in `docs/`.

### M3.6: Approvals UI

- **Files:** new `web/components/approvals/approval-inbox.tsx`, `approval-card.tsx`
- **Steps:**
  1. Show each pending action with the exact content, recipient, sending account and cost.
  2. Approve, edit (which creates a new approval with a new hash) or reject.
  3. Optionally mirror approvals to Slack.
- **Acceptance:** a browser smoke test where an edited approval executes the edited content, not the original.

---

## Phase 4: Campaign Launcher

### M4.1: Campaign schema and agent

- **Files:** migration `008_campaigns.ts`, `roles.ts` (role `campaign`), runtime handlers
- **Steps:**
  1. Add `campaigns` and `campaign_assets`.
  2. Add the tools `planCampaign`, `draftAsset` (email, LinkedIn, X, community post, partner kit), `generateCreative` (reuses `event-covers.ts`), `scheduleAsset` and `requestApproval`.
  3. Copy must follow the brand and must not invent facts. Dates and venues come only from confirmed draft fields.
- **Acceptance:** a test that a campaign plan for a host project produces a dated calendar, and that an asset referencing an unconfirmed date is rejected.

### M4.2: Luma publishing through the Executor

- **Files:** `executor/providers/luma.ts`, Producer and Campaign tool `prepareLumaEvent`
- **Steps:**
  1. Build the Luma create payload from confirmed fields only. Re-check the required fields in Luma's current API docs before coding.
  2. Publishing happens only through an approval.
  3. Store the external ID and URL in `executions` and show them on the timeline.
- **Acceptance:** a payload builder test (missing date → blocked), and executor tests with the fake provider.

### M4.3: Scheduled sends and posts

- **Files:** `scheduler.ts`, `executor.ts`, the social providers (draft-only adapters at first)
- **Steps:**
  1. Approved assets with `scheduled_for` run when due.
  2. Social channels start as "copy-ready plus reminder"; API posting comes later behind a feature flag.
- **Acceptance:** fake-clock tests that a due approved asset executes once and an unapproved one never does.

---

## Phase 5: Analyst and learning

### M5.1: Metrics ingestion

- **Files:** migration `009_metrics.ts`, `web/lib/server/analytics/` (UTM links, Luma guests, email events, optional HubSpot adapter)
- **Steps:**
  1. Add UTM-tagged links on every campaign asset.
  2. Ingest registrations, opens and replies, and meetings, saved as `metrics` rows with their source.
- **Acceptance:** unit tests for UTM generation and for each adapter with recorded payloads.

### M5.2: Analyst agent and post-event report

- **Files:** `roles.ts` (role `analyst`), new report view `web/components/projects/project-report.tsx`
- **Steps:**
  1. Add the tools `readMetrics`, `readCrm`, `writeReport` and `updatePreferences`.
  2. Reports show cost per registration and cost per meeting only when both numbers are known.
  3. Stored preferences (for example, "prefers workshops over booths, avoids events over $10k") are given to the Lead on the client's next project.
- **Acceptance:** a test where a second project's Lead context includes the learned preferences and the Lead's rationale cites them.

---

## Milestone checklist

| ID | Milestone | Depends on |
|---|---|---|
| M0.1 | Baseline green | — |
| M0.2 | Remove demo-specific prompt text | M0.1 |
| M0.3 | One runtime | M0.1 |
| M0.4 | Users and memberships | M0.3 |
| M1.1 | Project and playbook schema | M0.4 |
| M1.2 | Sponsor and host playbooks | M1.1 |
| M1.3 | Stage-aware limits and Lead fan-out | M1.2 |
| M1.4 | Triggers | M1.1 |
| M1.5 | Projects UI | M1.3, M1.4 |
| M2.1 | Source registry and discovered store | M1.1 |
| M2.2 | Fetch, render and search tools | M2.1 |
| M2.3 | Web Scout agent | M2.2, M1.3 |
| M2.4 | Scheduled discovery and freshness | M2.3, M1.4 |
| M2.5 | Qualifier agent | M2.3 |
| M2.6 | Map and list with discovered events | M2.3 |
| M3.1 | Contacts and threads schema | M1.1 |
| M3.2 | Prospector agent | M3.1, M2.2 |
| M3.3 | Approvals and Executor | M3.1 |
| M3.4 | Outreach and Inbox agent | M3.2, M3.3, M1.4 |
| M3.5 | Real email in and out | M3.4 |
| M3.6 | Approvals UI | M3.3 |
| M4.1 | Campaign schema and agent | M3.3 |
| M4.2 | Luma publishing | M4.1 |
| M4.3 | Scheduled sends and posts | M4.1, M2.4 |
| M5.1 | Metrics ingestion | M4.1 |
| M5.2 | Analyst agent and learning | M5.1 |

Once Phase 1 is merged, the Phase 2 and Phase 3 tracks (M2.x and M3.1–M3.3) can run in parallel Claude Code sessions, ideally in separate git worktrees. Don't let two sessions edit `roles.ts` or `repository.ts` at the same time; merge one before starting the other.
