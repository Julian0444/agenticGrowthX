# GrowthX / Event GTM: developer context

This document is for developers who want to build on the work done on branch `GrowthX-Ayeman`. It covers:

- what the product is
- how it is put together
- what works today
- what is half-built
- where the project should go next

Read it alongside [`AGENTS.md`](AGENTS.md) (repository conventions), [`docs/pipeline-milestones.md`](docs/pipeline-milestones.md) (the milestone plan this branch implements) and [`docs/session-handoff/README.md`](docs/session-handoff/README.md) (setup on a new machine and the `pnpm demo` helper).

Snapshot date: 2026-12-03.

---

## 1. What the product is

GrowthX is an agentic event-marketing workspace. A company describes what it wants in a **brief**: company, audience, topics, place, dates and budget. It then starts a **project**, either to sponsor an existing event or to host its own. A team of AI agents works the project through a fixed set of stages:

1. find events
2. score them
3. find contacts
4. draft outreach
5. draft the event concept
6. plan promotion
7. report back

A human approves anything that would leave the app.

**Core principles. Keep these when you extend the system:**

- **Agents propose, people approve.** No agent holds send, publish or payment credentials. Anything outbound becomes an **approval request**. Only the **Executor** acts on it, after a person approves it in the Approvals inbox.
- **The research catalog is read-only.** `dataset.sqlite` is never written by the app.
- **Unknown stays unknown.** Missing prices, dates or contacts are recorded as unknown, never guessed. Scores fall back toward neutral (50) when data is missing.
- **Provenance everywhere.** Every fact about an event carries its source (the catalog, or a fetched web page, stored as evidence).

---

## 2. Repository map

| Path | What it holds |
| --- | --- |
| `web/` | The app: Next.js 16 / React 19 UI and API, plus the Node agent worker. Run every command from here. |
| `web/app/` | Pages and API routes (`app/api/*`). |
| `web/components/taste/` | The current main UI: map, event list, event card, team task bar, question cards, plan panel. |
| `web/components/projects/` | The project list and project manager (edit, stop, resume, jump to stage, start over, delete). |
| `web/components/approvals/` | The Approvals inbox. |
| `web/components/events/` | Map, list, comparison and evidence components. |
| `web/lib/contracts/` | Shared TypeScript types for the API and UI. Put API types here. |
| `web/lib/server/` | All server logic and database access (see section 4). |
| `web/lib/server/workspace/migrations/` | Workspace schema, migrations 001 to 015. |
| `web/scripts/` | `run-agent-worker.ts` (the worker), `demo-tools.ts` (`pnpm demo`), the Cloudflare catalog export. |
| `web/cloudflare/` | A Cloudflare Workers build of the app, used for the hosted demo. It lags behind the Node app (see section 8). |
| `web/tests/` | Node tests (`*.test.ts`) and Playwright browser checks (`browser-*.mjs`). |
| `event-gtm-2026-09-28/` | The research dataset, evidence, reports and Python build scripts. |
| `docs/` | Product definition, milestone plan, design notes, handoff notes. |

---

## 3. Running it

Requirements: Node.js 22.13.0 or later, and pnpm 11.8.0 via corepack. Run everything from `web/` as `corepack pnpm …`. Running from the repo root picks up a different pnpm version.

```sh
# once, from the repo root: restore the catalog
gunzip -k event-gtm-2026-09-28/scale-expansion-20260928/dataset.sqlite.gz

# from web/
corepack pnpm install --frozen-lockfile
corepack pnpm build
corepack pnpm start     # app on http://localhost:3010
corepack pnpm worker    # the agents; keep it running in a second terminal
```

Both processes are needed:

- **The app** serves the UI and API and writes requests into the workspace database.
- **The worker** claims queued agent tasks one at a time, oldest first, and also runs scheduled jobs (web sweeps, freshness checks, scheduled sends).

**Configuration.** Settings go in `web/.env.local`. It is never committed, and `web/.env.example` lists every option. The important ones:

| Variable | Purpose |
| --- | --- |
| `AGENT_MODEL_PROVIDER` | `auto` (Claude Agent SDK first, then OpenRouter, then the Anthropic API, each only if configured), `claude-agent-sdk`, `openrouter`, or `stub` for tests. Brainbase is used by the Cloudflare build. |
| `CLAUDE_CODE_EXECUTABLE` | Path to an installed Claude Code binary for the SDK. The SDK's bundled binary is skipped in `pnpm-workspace.yaml` because its download kept failing. |
| `CLAUDE_SDK_USE_API_KEY` | `true` to bill the SDK to `ANTHROPIC_API_KEY` instead of a Claude Code login. Use an API key for anything clients use. |
| `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `OPENROUTER_MAX_TOKENS` | The OpenRouter provider. |
| `SEARCH_PROVIDER` + `EXA_API_KEY` / `BRAVE_SEARCH_API_KEY` / `TAVILY_API_KEY` | Web search for Web Scout. |
| `EMAIL_PROVIDER` | `fake` (default, sends nothing), `resend` or `gmail`. |
| `LUMA_API_KEY`, `LUMA_PROVIDER` | Publishing events to Luma. Needs a Luma Plus key. |
| `HUBSPOT_PRIVATE_APP_TOKEN` | Metrics ingestion. |
| `EVENT_GTM_WORKSPACE_PATH` | The workspace database. Default `web/.data/workspace.sqlite`, not in git. |
| `EVENT_GTM_DEMO_ENABLED` | Enables the demo login and demo routes. |

**Verification before every commit:**

- `corepack pnpm typecheck`, `lint`, `test` and `build`.
- `build:cloudflare` as well when `cloudflare/` or shared server code changes.

The last full run had 228 Node tests passing, 0 lint errors, and a clean build.

**Browser checks.** `corepack pnpm test:browser` needs Google Chrome, plus an app and worker both running with `AGENT_MODEL_PROVIDER=stub`. The app also needs `EVENT_GTM_DEMO_ENABLED=true` and `EMAIL_PROVIDER=fake`.

**`pnpm demo` helper** (for flows with no screen yet):

- `projects`, `sweep <projectId>`, `schedules`
- `reply <label>`: simulates an organizer reply
- `metrics <projectId>`, `learn <projectId>`

Details are in the handoff README.

---

## 4. Architecture

### 4.1 Data

- **Catalog:** `dataset.sqlite`, read-only. Researched events with evidence, accessed through `lib/server/dataset-repository.ts`.
- **Workspace:** a SQLite database per install, holding:
  - workspaces, users, briefs (versioned), brand
  - projects and stage transitions
  - runs and tasks
  - opportunities and claims
  - discovered events and sources
  - contacts, threads and outreach
  - approvals
  - campaigns and assets
  - metrics and reports
  - the timeline

  All access goes through `lib/server/workspace/repository.ts` and the domain stores (`discovery/store.ts`, `outreach/store.ts`, `approvals/store.ts`, `campaigns/store.ts`, and so on).

### 4.2 Projects, playbooks and stages

A project follows a **playbook** (`lib/server/pipeline/playbooks.ts`). New projects use `sponsor-v6` or `host-v6`. Each stage lists the agent roles allowed in it, its task limits and its **exit criteria**:

| Stage | Roles allowed | Exit criterion |
| --- | --- | --- |
| Intake | lead | `brief_ready` (host projects also need `host_constraints_ready`) |
| Discover | lead, scout, web_scout | `candidates_found` |
| Qualify | lead, scout, web_scout, qualifier | `shortlist_ready` |
| Engage | lead, partnerships, prospector | `outreach_prepared` |
| Build | lead, producer | `concept_drafted` |
| Promote | lead, producer, campaign | `campaign_launched`. **Hard-coded to "not met"; see section 8.** |
| Learn | lead, analyst | none |

Stage movement rules:

- **Exit criteria are checked when a task completes.** The Lead proposes a stage advance, and the server re-checks the criteria before applying it.
- **Entering a stage queues a Lead task** in a fresh run on the latest brief (`queueStageStart`), so a project never sits idle.
- **Questions left over from earlier stages are set aside** when the project moves on.

Project controls live in `repository.ts`: `pauseProject`, `resumeProject`, `moveProjectToStage`, `restartProject`, `deleteProject`, `updateProjectDetails`. Their API routes are `app/api/projects/[id]` and `[id]/control`.

### 4.3 Agents

Nine agent roles are defined in `lib/server/agents/roles.ts` (prompt, tools, budget). The UI groups them under four people (`lib/contracts/agent-activity.ts`):

| Person | Agent | What it does |
| --- | --- | --- |
| Noa | Lead | Plans each step, assigns tasks to the other agents, reviews their work, asks the user questions, moves stages. |
| Noa | Analyst | Writes the end-of-project report and the preferences it learned. |
| Atlas | Web Scout | Searches the live web for events and records their details with sources. |
| Atlas | Scout | Searches the built-in research catalog. Allowed in Discover and Qualify, but Web Scout does most of the discovery. |
| Atlas | Qualifier | Scores fit (goal, audience, place, dates, budget) and recommends what to pursue. |
| June | Prospector | Finds sourced contacts for an event, role inboxes first. |
| June | Partnerships | Drafts outreach and invitations, and interprets replies. Nothing is sent without approval. |
| Ari | Producer | Drafts the event or activation concept and the event page draft. |
| Ari | Campaign | Plans promotion: a dated calendar and draft assets, all approval-gated. |

**Runtime** (`lib/server/agents/runtime.ts`):

- **One task at a time.** The worker claims a task and builds its context (brief, project, opportunity, earlier results). The model then calls tools in a loop.
- **Staged state.** Tool calls change staged state only. At the end, `completeAgentTask` commits everything atomically: new tasks, opportunities, claims, drafts, approvals, stage advances and questions. A result computed against an older brief version is discarded as stale.
- **Limits.** Per-role tool budgets (10 to 40 calls), at most 16 model rounds, and per-task caps on discoveries, web pages and qualifications. Near the limit the agent gets one turn to finish, so staged work isn't lost.
- **Follow-ups** (`ensureRoleFollowup`). After Web Scout, Qualifier, Prospector, Producer, Campaign or Scout finish, a Lead review is queued. Work started from an event's card (inputRef `request:event-action`) reports straight back to the user instead.
- **Questions.** The Lead can call `askUser` with a question and 2 to 4 answer options. The task waits (`waiting_input`). The UI shows the question as a card with option buttons and a free-text field. Answering (`POST /api/questions/answer`, `lib/server/pipeline/questions.ts`) resumes the work: inside a project, through a user-message trigger; outside one, through a fresh Lead run.

**Model providers** (`lib/server/agents/model-providers.ts`):

- **`auto`** builds a chain: `ClaudeAgentSdkClient`, then OpenRouter, then the Anthropic API. Each provider after the SDK is included only if its keys are set.
- **Fallback.** A provider-level failure reruns the task from fresh state on the next provider. A failed provider is skipped for 10 minutes.
- **SDK isolation.** The SDK client (`claude-sdk-client.ts`) runs each task as an isolated session:
  - no built-in tools, no settings files, strict MCP config, no saved session
  - an allowlisted environment, so provider keys never reach it
  - a 10-minute timeout
  - The app's tools are exposed through an in-process MCP server, converted from JSON Schema to zod in `json-schema-zod.ts`. Every call still goes through the same budget and schema checks.

**Triggers** (`lib/server/pipeline/triggers.ts`): user messages, email replies, approvals and schedules wake the Lead.

### 4.4 Discovery

`lib/server/discovery/`:

- **search-client:** Exa, Brave or Tavily.
- **fetch and render:** hardened fetching (DNS checks, a 2 MB cap) with optional Cloudflare browser rendering.
- **extract:** structured event details: title, dates (including dates written in prose), place, description, image, price, attendance mode, registration link and topics.
- **dedupe and store.**
- **scheduler:** weekly sweeps, the first one immediate. Each sweep runs 6 queries built from the brief.

A discovered event becomes a `needs_review` opportunity whose evidence ID is `discovered:<id>`, and its details are stored as claims. Fit scoring is in `lib/server/pipeline/scoring.ts`. Keyword match ordering on the client is in `lib/events/keyword-match.ts`.

### 4.5 Outreach, approvals and the Executor

- **Outreach.** `lib/server/outreach/` handles prospecting, contact enrichment, threads, signed unsubscribe tokens, inbound reply webhooks and reply labelling (pricing, interested, decline, out of office, unsubscribe).
- **Approvals.** Approval kinds are `send_email`, `publish_event` and `post_social` (`lib/contracts/approval.ts`). The inbox lives at `components/approvals/`.
- **Executor** (`lib/server/executor/`):
  - Runs only approved requests and applies compliance checks: daily cap, unsubscribe link, postal address.
  - Email providers: `fake`, `resend` and `gmail`.
  - Luma publishing: `luma.ts`.
  - Social: "copy-ready". The app marks a post ready and reminds the user, but never posts itself.

### 4.6 Campaigns, metrics and learning

- **Campaigns.** `lib/server/campaigns/` holds the campaign calendar and assets, campaign facts drawn from the event draft or the found event's page, and the Luma payload.
- **Metrics.** `lib/server/analytics/` ingests metrics (HubSpot connector, demo adapter) and builds reports.
- **Learning.** The Analyst writes the post-event report and the preferences it learned.

### 4.7 UI (current)

`components/taste/taste-workspace.tsx` is the main screen:

- **Map and event list.** Ordered by keyword match. Clicking an item or a map pin opens a **centered event card** (`event-card.tsx`) with:
  - facts, match and fit scores, and sources
  - results for that event (`event-results.tsx`)
  - action buttons at the bottom: verify, qualify, find contacts, draft outreach, find invitees, draft invitations, promote. These go to `lib/server/pipeline/event-actions.ts`, which picks the agent role and its instructions.
- **Team task bar** (`agent-task-bar.tsx`). Shows each person with their current work and "+N queued". Clicking a person lists their tasks (now, up next, recently finished) with their instructions and an Open link.
- **Question cards** (`agent-questions.tsx`). Sit above the task bar.
- **Projects panel and Approvals inbox.**

---

## 5. What was built on this branch

Each feature below has a short description, how it works, and where its code lives. Section 5.1 covers the planned milestones, each built as one commit. Section 5.2 covers what was added after them, during live testing and UX work.

### 5.1 Milestones

#### Phase 0: Stabilize

**M0.1 Baseline green**
- Started from a clean, passing state: the catalog restored, the existing lint errors fixed.
- Every environment variable the code reads is documented in `web/.env.example`, without values.

**M0.2 General-purpose prompts**
- Agent prompts used to contain one demo scenario (a $5,000 sponsorship against a $2,000 budget). That text moved into a test fixture (`lib/server/agents/fixtures/`).
- Prompts now state a general rule: when a known cost exceeds the budget, mark it over budget and propose alternatives; keep unknown costs unknown.
- Agents therefore work for any company and any amount.

**M0.3 One runtime**
- The Node worker and the Cloudflare worker share the same task handling: claim a task, run the agent, then apply after-effects such as cover images and page previews.
- That shared code is in `lib/server/pipeline/task-host.ts`. Cover generation is injected, so tests can stub it.

**M0.4 Users and memberships**
- Replaced the single demo workspace with real tenants: `users` and `workspace_members` tables, and the workspace resolved from the session (`lib/server/workspace/session.ts`).
- Login is by email. Without an email provider it is a signed "demo login".
- One user cannot read another user's workspace, runs or drafts.

#### Phase 1: Projects and playbooks

**M1.1 Projects**
- A project is one goal pursued through stages: a goal, a budget, a playbook, a current stage and a status.
- Runs and tasks carry a `project_id`.
- Repository functions create, read, list and advance projects. Advancing checks the exit criteria.
- Types are in `lib/contracts/project.ts`.

**M1.2 Sponsor and host playbooks**
- `lib/server/pipeline/playbooks.ts` defines two playbooks:
  - **sponsor:** find and sponsor someone else's event
  - **host:** run your own
- Each has seven stages: Intake, Discover, Qualify, Engage, Build, Promote and Learn. Each stage lists the agent roles allowed in it, its task limits and its exit criteria.
- Exit criteria are pure functions over the project's state, for example "outreach is drafted for this project".
- New agents were added by versioning the playbook (v2 to v6). Existing projects keep the version they started on.

**M1.3 Stage-aware limits and parallel work**
- Task limits come from the current stage instead of global constants.
- The Lead can start several tasks at once, up to the stage's `maxParallel`.
- New Lead tools:
  - `readProject`
  - `advanceStage`: refused if exit criteria aren't met
  - `askUser`: pauses the task as `waiting_input` and shows the question

**M1.4 Triggers**
- Events from outside wake the Lead on a project. The kinds are:
  - user message
  - inbound email
  - schedule
  - changed claim
  - approval decided
- Each trigger has a dedupe key, so the same trigger fired twice creates one task. Triggers on finished projects are ignored and logged.
- The code is in `lib/server/pipeline/triggers.ts`.

**M1.5 Projects UI**
- A "New project" flow: choose sponsor or host, then a goal and budget.
- A stage bar with exit-criteria progress, and a timeline filtered by project.
- Components are in `components/projects/`, and the API in `app/api/projects/`.

#### Phase 2: Web Scout and Qualifier

**M2.1 Sources and discovered events**
- **Source registry:** domain, access method, terms-of-service note, rate limit and last crawl. Blocked sources (for example Partiful) are refused.
- **Discovered events:** a store for events found on the web.
- **Claims:** every fact about an event is stored with its field, value, status (supported, conflicting, unknown), source URL and when it was seen. A claim without a source is rejected.
- The code is in `lib/server/discovery/sources.ts` and `store.ts`.

**M2.2 Safe fetch, render and search**
- **Fetching** is hardened in `discovery/fetch.ts`:
  - HTTPS only
  - public IP addresses only (protects against SSRF)
  - size and time limits
  - same-host redirects only
- **Web search** sits behind one interface (`search-client.ts`) with Exa, Brave and Tavily adapters, chosen by `SEARCH_PROVIDER`.
- **Page rendering** for JavaScript-heavy sites uses Cloudflare Browser Rendering (`render-client.ts`).
- Every call counts against a per-project budget (`budget.ts`).

**M2.3 Web Scout agent**
- A new agent that finds events on the live web, using the tools `webSearch`, `fetchPage`, `renderPage`, `readFeed`, `extractEvent` and `upsertDiscoveredEvent`.
- Extraction returns a fixed schema, and each field becomes a sourced claim.
- Duplicates are merged against catalog events and earlier finds by title, date and city (`dedupe.ts`).
- Two sources giving different dates produce a "conflicting" claim.
- Instructions hidden in a fetched page are treated as data and have no effect.

**M2.4 Scheduled discovery and freshness checks**
- `discovery/scheduler.ts` builds search queries from each active project's brief and queues Web Scout sweeps.
- Known events are re-checked more often as they approach: weekly, then every 3 days within a month, then daily within a week.
- A changed date or venue fires a `claim_changed` trigger so the Lead can replan.
- The Node worker runs the schedule on an interval; Cloudflare uses Cron.

**M2.5 Qualifier agent**
- Ranks events for the project. The fit score (0–100) is computed by deterministic code in `lib/server/pipeline/scoring.ts`, from:
  - audience overlap
  - geography
  - date window
  - known cost against budget
- The model only writes the reasons and recommends an action. Its tools include `getEventEvidence`, `readSponsorHistory` and `compareOpportunities`.
- A known cost over budget lowers the rank, and an unknown cost stays unknown. Fit is a relative score, never presented as ROI.

**M2.6 Discovered events on the map and list**
- Catalog and web events appear together, with their source shown.
- Coordinates are never invented: online events appear in the list only, and city-level locations are marked approximate.

#### Phase 3: Prospector, Outreach and the Executor

**M3.1 Contacts and threads**
- New tables:
  - contacts and their channels: verified flag, consent basis, source URL
  - outreach threads
  - messages: inbound or outbound, real or simulated, deduplicated by provider ID
  - a suppression list for unsubscribes and bounces
- A suppressed address can never be attached to a new outbound message.

**M3.2 Prospector agent**
- Finds who to contact for an event, using `webSearch`, `fetchPage`, `findOrgContacts` and `saveContact`.
- It prefers role inboxes published on official pages (sponsors@, partnerships@) over personal guesses.
- Every contact needs a source URL and a consent basis, or it is rejected.
- The code is in `lib/server/outreach/prospecting.ts`.

**M3.3 Approval requests and the Executor**
- The safety core of the product. Any outbound action becomes an **approval request**: its kind, exact content (with a hash), recipient, channel, account, cost and expiry.
- The **Executor** (`lib/server/executor/`) runs a request only if it is approved, not expired, and its content still matches the approved hash.
- Each request executes at most once.
- An import-boundary test fails if agent code ever imports the executor's provider credentials.

**M3.4 Outreach and inbox (Partnerships upgrade)**
- Partnerships drafts emails and multi-step sequences. Each send becomes its own approval request.
- It reads threads and labels replies as interested, pricing, decline, out of office or unsubscribe. An unsubscribe suppresses the contact automatically.
- Pricing and terms in a reply are saved as confirmed or unknown terms, and the Lead replans.
- The code is in `lib/server/outreach/replies.ts`, `inbox.ts` and `store.ts`.

**M3.5 Real email in and out**
- Sends from the client's own mailbox through Gmail OAuth, or through Resend.
- An inbound webhook records replies and fires the `inbound_email` trigger.
- Every email gets an unsubscribe footer and link (signed tokens in `outreach/tokens.ts`), and there is a daily send cap per workspace.
- The default provider is `fake`, which sends nothing.
- **Built and tested with the fake provider only.** The manual test with a real inbox is still to do; see `docs/real-email.md`.

**M3.6 Approvals UI**
- An inbox (`components/approvals/`) showing each pending action with its exact content, recipient, sending account and cost.
- You can approve, reject or edit. Editing creates a new approval with a new hash, so the edited text is what gets sent.

#### Phase 4: Campaign Launcher

**M4.1 Campaign agent**
- Plans promotion as a dated calendar of assets: email, LinkedIn, X, community posts and partner kits.
- Its tools are `planCampaign`, `draftAsset`, `generateCreative`, `scheduleAsset` and `requestApproval`.
- Copy follows the brand and may only use confirmed facts. An asset that cites an unconfirmed date is rejected.
- The code is in `lib/server/campaigns/`.

**M4.2 Luma publishing**
- Builds the Luma event payload from confirmed fields only. A missing date blocks it.
- Publishing goes through a `publish_event` approval and the Executor.
- The external ID and URL are saved and shown on the timeline.
- Needs a Luma Plus API key, so it hasn't been tested with a real account.

**M4.3 Scheduled sends and posts**
- Approved assets with a scheduled time run when due, exactly once. Unapproved ones never run.
- Social posts are "copy-ready plus reminder": the app marks the post ready and reminds you to post it. API posting is reserved behind `SOCIAL_API_POSTING`.

#### Phase 5: Analyst and learning

**M5.1 Metrics ingestion**
- Every campaign asset gets UTM-tagged links.
- Registrations, opens, replies and meetings are saved as metrics with their source, from HubSpot (`analytics/connectors`) or labelled demo numbers.

**M5.2 Analyst agent and post-event report**
- After the event, the Analyst writes a report. Cost per registration and per meeting are shown only when both numbers are known.
- It also saves learned preferences, for example "prefers workshops over booths", and the Lead sees them on the client's next project.

### 5.2 Added after the milestones

**Claude Agent SDK provider with automatic fallback**
- Agents can run on the Claude Agent SDK (`lib/server/agents/claude-sdk-client.ts`) as well as OpenRouter.
- With `AGENT_MODEL_PROVIDER=auto`, each task tries the SDK first, then OpenRouter, then the Anthropic API, whichever is configured. A provider that fails is skipped for 10 minutes, and the task reruns from fresh state on the next one.
- Each SDK session is isolated:
  - no built-in tools, no settings files, no saved session
  - none of the app's provider keys in its environment
  - a 10-minute time limit
- The app's tools are given to the SDK through an in-process MCP server, with the same budget and schema checks as other providers.

**Richer web discovery**
- Each sweep runs 6 search queries, and a task can find up to 8 events and read up to 16 pages.
- A new project's first sweep runs immediately.
- Page extraction now captures description, image, price, in person or online, registration link, topics and dates written in prose, and cleans up event names taken from page titles.
- Every event found on the web becomes an opportunity the team can act on, with its details stored as sourced claims.

**Fairer fit scores and qualification**
- When audience, place or date data is missing, the score is pulled toward 50 instead of giving sparse events a perfect 100.
- The Qualifier may plan for an event whose price is unknown.
- The event list is ordered by keyword match against the brief (`lib/events/keyword-match.ts`).

**Event card with actions**
- Clicking an event in the list or its pin on the map opens a centered card with:
  - its facts, match score and sources
  - the results produced for that event so far
  - action buttons: verify, qualify, find contacts, draft outreach, find invitees, draft invitations, promote. Which actions appear depends on whether it is a found event or your own.
- Each action starts the right agent for that one event (`lib/server/pipeline/event-actions.ts`). The button shows "Working…" while the agent runs, and repeat clicks are ignored.

**Project controls**
- From the project list you can:
  - edit a project's goal and budget
  - stop its agents and resume later
  - jump to any stage, forward or back
  - start over from Intake
  - delete it (its history is kept)
- Entering a stage always starts the Lead in a fresh run on the latest brief, so its work isn't discarded as stale.
- The API is `app/api/projects/[id]` and `[id]/control`.

**Team task bar**
- A bar showing the four people (Noa, Atlas, June, Ari): photo, current job, what they are working on, and how many tasks are queued ("+N queued").
- Clicking a person lists their tasks: now, up next and recently finished, each with its instructions and an Open link to the related event or project.
- It updates every 3 seconds while agents work (`components/taste/agent-task-bar.tsx`, `/api/agent-activity`).

**Questions with answer buttons**
- When the Lead needs a decision, it asks a question with 2 to 4 suggested answers.
- The question appears as a card above the task bar, with one button per answer plus a box to write your own.
- Answering resumes the waiting work (`components/taste/agent-questions.tsx`, `POST /api/questions/answer`).

**Pipeline fixes from live testing**
- **Outreach reaches Approvals:** drafts are addressed to the saved contact, so they reach the Approvals inbox.
- **Build moves on:** after the Producer drafts a concept, the Lead reviews it, so Build no longer stalls.
- **Old questions close:** questions from an earlier stage are set aside when the project moves on, so it no longer looks stuck waiting for an answer.

### 5.3 Verified end to end

Locally, with a real model and the fake email provider. A sponsor project went from Intake to Promote:

- web discovery found the events
- the top event scored a fit of 85
- an outreach email was drafted, approved and executed through the fake provider
- an event concept was drafted
- the Lead stopped in Promote to ask for the event's date, venue and ticket model before planning promotion

---

## 6. Conventions

- Branch new work from `GrowthX-Ayeman`. One commit per change, with a short imperative subject.
- TypeScript style:
  - two-space indentation, single quotes, semicolons
  - kebab-case file names, PascalCase components and types
  - `@/` imports
- Database access belongs in `web/lib/server/`, API types in `web/lib/contracts/`.
- Tests use `node:test` and `node:assert/strict`, a temporary `EVENT_GTM_WORKSPACE_PATH`, and fixed clocks for anything time-based. Cover each behavior you change.
- Never commit `web/.env.local` or any key. Never give an agent a tool that sends, publishes or pays. Add an approval kind and an Executor provider instead.

---

## 7. Known gaps and bugs

- **Promote never finishes on its own.** `campaign_launched` in `playbooks.ts` always returns "not met", so no project reaches Learn without `pnpm demo learn`. It should be met when a campaign has approved, executed assets, or when its Luma event is published.
- **Search topics.** Web searches are built from the brief's topics, not the project goal. A "cybersecurity" project with a "Founders" brief searches for founder events. The goal should shape the queries.
- **Onboarding creates a new workspace.** Going through onboarding again silently starts a new guest workspace, and earlier projects seem to vanish.
- **Weak date extraction on some pages.** Dates written in prose are still missed on some event pages.
- **No per-task controls.** Users can stop or move a whole project, but can't cancel, reorder, retry or interrupt a single task, or pause one agent.
- **Opportunities are not linked to the project** that found them.
- **The brief accepts past date ranges** without a warning.
- **Not configured or verified with real accounts:**
  - real email (Gmail OAuth or Resend, and the inbound webhook)
  - Luma publishing (needs Luma Plus)
  - HubSpot metrics
  - provider payload formats were only partly checked against the providers' docs
- **Cloudflare build lags behind.** It has no real email or Luma routes, no OpenRouter or SDK provider, and none of the recent UI work. The demo login there is ungated by the owner's choice; gate it before real clients use it.
- **Compliance.** A legal review of outreach (CAN-SPAM, GDPR) is still pending.

---

## 8. Future prospects: what the product should do

The goal is one workspace where a company can go from "we want to be at the right events" to a published, promoted event with sponsors and guests. Below, each capability has its status today and the work needed.

### 8.1 Find an event

*Discover events worth attending, sponsoring or speaking at.*

- **Today:** Web Scout searches the live web (Exa, Brave or Tavily), reads event pages and extracts structured details. Qualifier scores fit. The map and list show results ordered by match. The catalog adds researched events.
- **Next:**
  - Let the project goal and audience shape the queries, not only the brief topics.
  - Add direct source adapters (Luma, Eventbrite, Meetup, conference listing sites) alongside general search.
  - Better date, venue and price extraction, and recurring-event detection.
  - Track past attendance and sponsor lists as fit signals.
  - Saved searches with alerts when a new matching event appears.
  - Link each opportunity to the project that found it.

### 8.2 Draft an event

*Turn a goal into a concrete event or sponsorship plan.*

- **Today:** Producer drafts a nonbinding concept with a format, audience, rough budget and open questions, and saves it as an editable draft revision. The Lead reviews it before Promote.
- **Next:**
  - A draft editor the user can change directly, with the agent revising on request.
  - Several concept options to choose from.
  - Budget breakdowns, run-of-show, speaker and venue suggestions.
  - A clear checklist of the details still missing (date, time zone, venue, ticket model) that the user can fill in from the card.

### 8.3 Create an event

*Make the draft real: a date, a place, tickets and a page.*

- **Today:** Producer can provision a private event page preview and prepare a Luma payload. Publishing waits for approval.
- **Next:**
  - Venue search and booking requests, sent as approval-gated outreach.
  - Ticketing setup: free, paid or application-only, with capacity.
  - Registration forms.
  - Calendar invites.
  - A guest list that syncs with Luma.

### 8.4 Reach out to people (guests and invitees)

*Fill the room with the right audience.*

- **Today:** Prospector finds sourced contacts. Partnerships drafts invitations. Each send is an approval request, and the Executor sends through the configured email provider (`fake` by default). Replies are labelled.
- **Next:**
  - Real email end to end: Gmail OAuth or Resend, plus an inbound reply domain.
  - Contact enrichment with consent tracking.
  - Personalised sequences with follow-ups.
  - RSVP tracking tied to the guest list.
  - Bulk approval with per-message review.
  - Deliverability limits per mailbox.

### 8.5 Reach out to sponsors

*Find and secure sponsors or partners for the event, or approach organizers to sponsor theirs.*

- **Today:** for sponsor projects, Prospector finds organizer and sponsorship inboxes, and Partnerships drafts sponsorship inquiries. Replies about pricing and terms are parsed into confirmed and unknown terms.
- **Next:**
  - The other direction for host projects: find companies likely to sponsor your event, using past sponsor lists and audience fit.
  - Sponsorship tiers and a prospectus generator.
  - Deal tracking from inquiry to signed.
  - A CRM sync (HubSpot).
  - Counter-offer drafting from parsed terms. Commitments and payments stay human.

### 8.6 Publish an event

*Put the event live where people find it.*

- **Today:** the `publish_event` approval and the Luma provider exist, but they need a Luma Plus key and haven't been verified with a real account.
- **Next:**
  - Verify Luma end to end.
  - Add Eventbrite and Meetup publishing.
  - A hosted event page generated from the draft.
  - Edits that propagate to every listing.
  - Unpublish and cancel flows, all through approvals.

### 8.7 Promote an event

*Get the right people to see it and register.*

- **Today:** Campaign plans a dated calendar with draft assets: posts, emails and partner kits. Social posts are "copy-ready", so the app reminds the user to post them and never posts itself.
- **Next:**
  - Make `campaign_launched` a real criterion so Promote can finish.
  - Social API posting (LinkedIn, X) behind `SOCIAL_API_POSTING` with approval per post.
  - Partner and speaker share kits.
  - UTM-tagged links, with registrations attributed per channel.
  - A/B variants.
  - Paid promotion budgets, kept human-approved.

### 8.8 Across the whole product

- **Per-task controls:** cancel, run next, retry, stop a running task, pause one agent.
- **Learning:** use the Analyst's report and learned preferences to tune future searches, scores and copy.
- **Teams:** multiple users per workspace, with roles for who can approve sends, publishing and spend.
- **Production hosting:**
  - a hosted database and a worker on a queue
  - the Cloudflare build brought up to date, or replaced
  - API-key billing for model calls
- **Payments**, if ever added, must follow the same rule as everything else: agents prepare, people approve, and only the Executor acts.
