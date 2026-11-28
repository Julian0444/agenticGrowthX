# GrowthX multi-agent pipeline: from finding events to marketing them

Status: design proposal, November 25, 2026. It builds on the code as of the initial commit (`4870c48`) and the September docs (`product-definition.md`, `agent-implementation-plan.md`, `backend-review-20260928.md`). Nothing here is implemented yet.

**Goal:** make GrowthX cover the whole event lifecycle for two kinds of clients:

- **Sponsors and investors:** companies that want to find events worth sponsoring, speaking at or attending, and then act on them.
- **Hosts:** companies that want to create their own event, find co-hosts, sponsors and speakers, and then fill the room.

Each stage is handled by a specialized agent, and the agents pass work to each other through persisted tasks. A human approves anything irreversible.

---

## 1. What already exists

The repo is further along than a prototype. The agent framework is real and well guarded. What limits it is scope, not architecture.

| Layer | What's there | Where |
|---|---|---|
| **Research catalog** | About 21.7k event editions with claims, sources, sponsor roles and costs, built by Python pipelines. Read-only from the app. | `event-gtm-2026-09-28/`, `web/lib/server/dataset-repository.ts`, `web/cloudflare/catalog.ts` |
| **Workspace store** | A separate writable SQLite database with workspaces, versioned briefs, opportunities, runs, tasks, timeline events, drafts, inbound replies, brands and previews | `web/lib/server/workspace/migrations/001_initial.ts`, `002_brand.ts`, `repository.ts` |
| **Task engine** | Leased task claims, retries, idempotency keys, atomic "complete task + write effects + enqueue follow-ups", and stale-brief detection | `repository.ts` (`claimNextTask`, `completeAgentTask`, `failTask`) |
| **Agent runtime** | A tool-use loop with per-role tool allowlists, local schema validation, caps on calls, rounds and fetches, an SSRF-safe source fetcher, and evidence-ID checks on every write | `web/lib/server/agents/runtime.ts` |
| **Four roles** | **Lead** (plans and assigns work), **Scout** (searches the catalog and verifies facts), **Partnerships** (drafts outreach and interprets replies), **Producer** (event concept, Taste-grounded landing page) | `web/lib/server/agents/roles.ts` |
| **Model providers** | Anthropic directly, or Brainbase-managed threads on Cloudflare | `model-client.ts`, `brainbase-client.ts` |
| **Two hosts** | A Node worker (`pnpm worker`) for local runs, and a Cloudflare Durable Object per workspace that runs tasks from an alarm loop | `web/scripts/run-agent-worker.ts`, `web/cloudflare/worker.ts` |
| **Brand and design** | Taste Labs brand extraction, event-design grounding, generated covers (Workers AI), signed share links for previews | `web/lib/server/taste/client.ts`, `web/cloudflare/event-covers.ts`, `shared-preview.ts` |
| **UI** | Map-first workspace, event dossier, agent timeline, event studio, prepared demo | `web/components/` |

### Patterns worth keeping

- **Agents coordinate through typed task records, not chat.** Every handoff can be inspected and replayed.
- **The model only proposes changes.** The runtime validates them and commits them atomically (`StagedState` → `completeAgentTask`).
- **Evidence is mandatory.** `saveOpportunity`, `saveClaim` and `proposePlan` reject evidence IDs that don't belong to the event.
- **External content is treated as untrusted data.** Web pages, replies and brand output never count as instructions.
- **Nothing leaves the building.** The agents never send, publish or spend.

## 2. Gaps between today and the full pipeline

| Gap | Why it blocks the vision | Evidence in code |
|---|---|---|
| **No live web discovery** | Scout can only search a frozen September catalog. 81% of it is Helsinki municipal events, and only about 269 tech events are in the future. | Scout prompt: "there is no open-web search tool"; `searchCatalog` → `searchEvents` |
| **One Scout pass per run, 10 tasks per run, 1 follow-up per task** | A full pipeline (discover → qualify → engage → produce → promote) can't fit in one run. | `MAX_TOTAL_RUN_TASKS = 10`, `MAX_DERIVED_TASKS = 1`, guard in `normalizeTaskInput` |
| **No contacts or people model** | `readContact` returns sponsor *organizations* from the catalog. There's no person, role, verified channel or consent. | `runtime.ts` `readContact` |
| **No real outbound or inbound** | Outreach is draft-only. Inbound replies can only be simulated. There's no approval table and no executor. | `/api/inbound/reply` requires `simulated: true`; no `approval_requests` table |
| **No marketing stage** | Producer stops at a private landing page. Nothing handles promotion, channels, audiences or registrations. | Producer prompt and tools |
| **No measurement loop** | Nothing records outcomes such as registrations, meetings or pipeline, so nothing can learn. | `Learning Agent` is listed as post-MVP in `product-definition.md` |
| **Single demo tenant** | `getDemoWorkspaceId()` is used everywhere, with no users or memberships. | `repository.ts`, `worker.ts` |
| **Two runtimes drifting apart** | The Node and Cloudflare paths have different features (covers and design are Cloudflare-only). | `worker.ts` vs `app/api/*` |
| **Prompts encode demo scripts** | The Lead prompt hard-codes the "$5,000 vs $2,000 budget" scenario. | `roles.ts` Lead instructions |
| **Unfinished items** | The Producer path was never verified end to end with a live provider, and two lint errors remain. | `agent-implementation-plan.md` status table |

---

## 3. Target pipeline

### 3.1 Shape

Instead of one run with a hard-coded chain, a client starts a **Project** (for example, "Sponsor 3 AI infra events in SF in Q1" or "Host a 60-person founder dinner in NYC in March"). Each project follows a **playbook**: a template of stages. Inside each stage, the Lead still decides the next task dynamically. Projects run for weeks and span many runs. They wake up on inbound email, schedules and date changes.

```mermaid
flowchart LR
  subgraph Intake
    I[Intake & Brand Analyst]
  end
  subgraph Discover
    WS[Web Scout]
    CS[Catalog Scout]
  end
  subgraph Decide
    Q[Qualifier / Strategist]
    L((Lead / Orchestrator))
  end
  subgraph Engage
    P[Prospector]
    O[Outreach & Inbox]
  end
  subgraph Build
    PR[Producer]
  end
  subgraph Promote
    C[Campaign Launcher]
  end
  subgraph Learn
    A[Analyst]
  end

  I --> L
  L --> WS & CS --> Q --> L
  L --> P --> O
  O -- replies --> L
  L --> PR --> C
  C --> A
  O --> A
  A -- preferences & outcomes --> L

  O -. approval .-> X[[Executor: send / publish / pay]]
  C -. approval .-> X
```

The Lead stays the hub. It is the only role that creates projects or plans and resolves conflicts. Every other agent requests work from it rather than calling another agent directly. This keeps the existing invariant that "the backend enforces permissions, dependencies and limits."

### 3.2 Two playbooks, one set of agents

| Stage | **Sponsor / invest** playbook | **Host** playbook |
|---|---|---|
| Intake | Brand, ICP, budget, regions, goals (pipeline, hiring, awareness) | The same, plus format, size, date window and venue constraints |
| Discover | Web Scout finds upcoming events where the ICP gathers | Web Scout finds comparable events, venues, possible co-hosts and speakers |
| Qualify | Qualifier scores fit, audience overlap, sponsor packages, price and history | Qualifier ranks venues and co-hosts, and checks date conflicts with competing events |
| Engage | Prospector finds organizer contacts. Outreach asks for the prospectus, negotiates and handles replies. | Prospector finds sponsors, speakers and co-hosts. Outreach invites and coordinates. |
| Build | Producer creates the activation plan (booth, workshop, side event) | Producer creates the event concept, agenda, landing page and run-of-show |
| Promote | Campaign promotes the activation and books meetings in advance | Campaign handles the launch: Luma or registration page, email, social, community posts, partner kits |
| Learn | Analyst tracks leads, meetings, cost per meeting and renewal advice | Analyst tracks registrations, show rate, sponsor value and next-edition advice |

This also opens a **two-sided** option: a host's "find sponsors" work and a sponsor's "find events" work hit the same catalog, so GrowthX can eventually match the two sides directly.

---

## 4. Agent roster

There are eight agent roles plus one non-AI executor. Existing roles keep their names and personas (Noa, Atlas, June, Ari) so the UI doesn't break.

| # | Agent | Status | Responsibility | Key tools | Writes |
|---|---|---|---|---|---|
| 1 | **Lead / Orchestrator** (Noa) | Exists, extend | Picks a playbook, moves between stages, assigns tasks, replans on new facts, asks the human | `readProject`, `advanceStage`, `createTask` (multi), `proposePlan`, `requestApproval`, `askUser` | Plans, stage transitions, tasks |
| 2 | **Intake & Brand Analyst** | Split out of Lead | Turns website, Taste brand and user answers into a structured ICP and constraints, tagging each field as website, inferred or confirmed | `readBrand`, `fetchWebsite`, `saveCompanyProfile` | `company_profiles` |
| 3 | **Web Scout** (Atlas) | New, the big one | Finds *new* events on the live web and normalizes them into claims with provenance | `webSearch`, `fetchPage`, `renderPage` (JS), `readFeed` (iCal/RSS/API), `extractEvent`, `upsertDiscoveredEvent` | `discovered_events`, `claims` |
| 4 | **Catalog Scout** | Exists (current Scout) | Retrieves and verifies from the curated catalog | Current Scout tools | Opportunities, claims |
| 5 | **Qualifier / Strategist** | New (planned in product-definition) | Scores fit against the ICP. Pulls sponsor packages, pricing and history. Recommends attend, sponsor, speak or host, with reasons. | `getEventEvidence`, `readSponsorHistory`, `compareOpportunities`, `scoreFit` | Ranked shortlist with reasons |
| 6 | **Prospector** | New | Finds the *people*: organizers, sponsorship leads, speakers, co-hosts, sponsors for a host's event. Saves only verified public channels. | `webSearch`, `fetchPage`, `findOrgContacts` (enrichment API), `saveContact` | `contacts`, `contact_channels` |
| 7 | **Outreach & Inbox** (June) | Extends Partnerships | Writes sequences, personalizes them, queues sends for approval, reads real replies, classifies them, extracts terms and replans | `draftOutreach`, `scheduleSequence`, `readThread`, `classifyReply`, `saveTerms`, `requestApproval` | `outreach_threads`, `messages`, `approval_requests` |
| 8 | **Producer** (Ari) | Exists | Event or activation concept, budget, agenda, run-of-show, landing preview | Current tools, plus `readVendors` and `draftRunOfShow` | Drafts, previews |
| 9 | **Campaign Launcher** | New | Plans the go-to-market for the event: channels, calendar, copy, assets, partner kits. Prepares the Luma or registration page and email and social posts, all approval-gated. | `planCampaign`, `draftAsset` (email, LinkedIn, X, community), `generateCreative`, `prepareLumaEvent`, `scheduleAsset`, `requestApproval` | `campaigns`, `campaign_assets` |
| 10 | **Analyst / Learning** | New | Pulls outcomes (registrations, opens, replies, meetings, CRM), writes post-event reports and updates preferences the Lead reads | `readMetrics`, `readCrm`, `writeReport`, `updatePreferences` | `metrics`, `reports`, `preferences` |
| — | **Executor** | New, **not an LLM** | Runs an approved action exactly as approved: send an email, create a Luma event, post, pay | Provider SDKs | `executions` |

**Why the executor is separate:** agents never hold send, publish or payment credentials. The executor only runs an `approval_request` whose stored payload hash matches what the human approved. `product-definition.md` already requires this ("Contacting a real person… requires an approved action showing recipient, channel, content and account").

---

## 5. Web Scout in detail

This is the most valuable new piece and the one with the most legal risk. The research already found that the obvious sources are closed:

- Eventbrite's global search API was retired in 2019.
- Partiful's terms prohibit scraping.
- Luma's API is per-calendar and requires Plus.

So Web Scout is source-aware instead of a general-purpose scraper.

1. **Source registry** (`sources` table). Each source records its domain, access method (`api`, `ical`, `rss`, `sitemap`, `html_allowed`, `search_only`), ToS notes, rate limit and last crawl. Hosts not in the registry are reached only through search results and fetched once, for verification only.
2. **Discovery loop.** A scheduled job (Cloudflare Cron or Queues) runs `webSearch` queries built from each project's ICP. Examples: "AI infrastructure conference San Francisco 2027 sponsorship prospectus", "{competitor} sponsor 2026". It also polls feeds on the registry.
3. **Extraction.** `fetchPage` reuses the existing hardened fetcher (`fetchCatalogSource`: HTTPS only, public IPs, size and time caps, same-host redirects). JS-heavy pages go through headless rendering, such as Cloudflare Browser Rendering. A small model extracts a fixed schema: title, dates, city, venue, organizer, audience size *with source*, sponsor tiers, prospectus URL and contact page.
4. **Normalize into claims.** Writes go to a new writable `discovered_events` store, not the read-only research catalog. Each field becomes a claim with source URL, `observedAt`, and status (`supported`, `pending`, `conflicting`). Duplicates are merged against catalog edition IDs and against each other (title + date + city fuzzy match).
5. **Freshness.** Events are re-verified on a schedule that tightens as the event approaches. A date change emits an event that wakes the Lead on any project that depends on it, matching the existing rule that a changed date or budget invalidates dependent proposals.

Guardrails carried over from today: never invent coordinates, never treat a past sponsor logo as current interest, and keep "unknown price" as unknown.

---

## 6. Coordination mechanics

### 6.1 New concepts

| Concept | What it is | Replaces or extends |
|---|---|---|
| **Project** | A long-lived goal with a playbook, a budget and a stage | Wraps today's runs (a project has many runs) |
| **Playbook** | Stage list + allowed roles per stage + exit criteria (for example, "Qualify exits when 3 or more opportunities have fit ≥ 60 and a known cost") | Replaces the hard-coded handoffs in prompts |
| **Triggers** | `inbound_email`, `schedule`, `claim_changed`, `approval_decided`, `metric_threshold`, `user_message` | Generalizes `recordInboundReply` |
| **Approval request** | Exact payload + hash, recipient, channel, account, cost, expiry, and a decision | New |
| **Budgets** | Per-project caps on model tokens, fetches, sends per day and money (always approval-gated) | Generalizes `MAX_*` constants |

### 6.2 Changes to the runtime limits

- Keep the per-task caps (`MAX_TOOL_CALLS`, `MAX_MODEL_ROUNDS`) because they're good.
- Make `MAX_TOTAL_RUN_TASKS` and the "one Scout pass" rule **per stage**, not per project, and read them from the playbook.
- Let the Lead stage up to *N* parallel tasks in one decision. For example, Prospector on three opportunities at once. The task engine already supports concurrent claims.
- Move scenario-specific text out of `roles.ts` (the $5,000 example) and into playbook fixtures.

### 6.3 Example handoff (sponsor playbook)

```text
Intake    → Lead:       ICP = platform eng leads, Series B–D; budget $15k; SF/NYC; Q1.
Lead      → Web Scout:  find Q1 events where the ICP gathers.          (stage: Discover)
Web Scout → Lead:       11 events found, 7 with dates confirmed by a source.
Lead      → Qualifier:  rank them; pull prospectuses.                  (stage: Qualify)
Qualifier → Lead:       top 3. #1 has a $12k tier (prospectus PDF); #2 price unknown.
Lead      → Prospector: find the sponsorship contact for #1 and #2.    (stage: Engage)
Prospector→ Outreach:   sponsorships@… found on the official site (verified).
Outreach  → Human:      APPROVAL — 2 emails, from you@company.com, exact text.
Executor  → sent. Three days later a reply arrives and the inbox trigger wakes Outreach.
Outreach  → Lead:       #2 is $18k but includes a speaking slot; workshop slot $4k.
Lead      → Producer:   design a $4k workshop activation for #2.        (stage: Build)
Producer  → Campaign:   activation ready.                               (stage: Promote)
Campaign  → Human:      APPROVAL — pre-event email to 40 target accounts + 3 LinkedIn posts.
Analyst   → Lead:       after the event: 22 meetings, $X per meeting; recommend renewal.
```

---

## 7. Data model additions

These go in a new migration (`003_pipeline.ts`) next to the existing tables:

```text
projects            (id, workspace_id, playbook, stage, goal, budget_json, status, created_at…)
playbooks           (id, kind: sponsor|host, stages_json, version)
company_profiles    (workspace_id, field, value, provenance: website|inferred|confirmed)
sources             (id, domain, method, tos_note, rate_limit, last_crawled_at)
discovered_events   (id, catalog_edition_id?, title, start, end, city, country, url, status…)
claims              (id, subject_type, subject_id, field, value, status, source_url, observed_at)
contacts            (id, workspace_id, org, name?, role, source_url, verified_at)
contact_channels    (id, contact_id, kind: email|form|linkedin, value, verified, consent_basis)
outreach_threads    (id, project_id, opportunity_id, contact_id, status)
messages            (id, thread_id, direction, provider_message_id UNIQUE, body, simulated)
approval_requests   (id, project_id, kind, payload_json, payload_hash, cost, status, decided_by, decided_at)
executions          (id, approval_id UNIQUE, provider, external_id, status, error)
campaigns           (id, project_id, goal, channels_json, calendar_json, status)
campaign_assets     (id, campaign_id, channel, content_json, scheduled_for, approval_id?)
metrics             (id, project_id, source, name, value, observed_at)
users, workspace_members   (finishes the P0 multi-tenant gap)
```

The `UNIQUE` constraints on `provider_message_id` and `approval_id` keep the repo's rule that replaying work must never apply an effect twice.

---

## 8. Integrations

| Need | Options | Notes |
|---|---|---|
| Web search | A search API (Brave, Tavily, Exa, SerpAPI), or Anthropic's server-side web search tool | Store each query and result URL as provenance |
| JS rendering | Cloudflare Browser Rendering, or Playwright on the Node worker | Only for registry-allowed hosts or one-off verification |
| Contact enrichment | Apollo, Hunter, Clearbit-style APIs, or official "contact / sponsor" pages | Save the source and the consent basis. Prefer role inboxes (sponsors@…). |
| Email send + inbound | Gmail or Microsoft Graph (send as the user), or Resend/Postmark with inbound webhooks | Sending *as the client* is better for deliverability and trust. Needs OAuth per user. |
| Event publishing | Luma API (`name`, `start_at`, `timezone` required; confirm against the current docs) | Already planned as "Create in Luma" behind approval |
| Social | LinkedIn and X APIs, or "copy-ready" drafts as a first step | Start with drafts plus a schedule; API posting later |
| CRM / metrics | HubSpot, Salesforce, Luma guest list, UTM links | Feeds the Analyst |
| Coordination mirror | Slack channel per project (already listed as P1) | Approvals can also be approved from Slack |

---

## 9. Where it runs

Pick **one** production runtime. Cloudflare already has more of the product (covers, share links, a Durable Object per workspace), so the recommendation is:

- **One Durable Object per workspace** owns that workspace's SQLite and task loop. This exists today.
- **Cloudflare Queues** for Web Scout crawl jobs and executor jobs, so slow fetches don't hold the workspace alarm.
- **Cron Triggers** for discovery sweeps, freshness checks and campaign schedules.
- **An email webhook route** that writes `messages` and fires the `inbound_email` trigger.
- Keep the Node worker for local development and tests only, sharing `runtime.ts` and `roles.ts`.

Model choice: a cheaper model for extraction and classification (Web Scout extraction, reply classification), and a stronger model for Lead, Qualifier, Outreach writing and Producer. The `AgentModelClient` interface already allows per-role clients.

---

## 10. Phased roadmap

| Phase | Scope | Done when |
|---|---|---|
| **0. Stabilize** | Finish the live Producer run, fix lint, run on one runtime, remove demo-specific prompt text, add users and memberships | The September acceptance checklist passes with a real provider |
| **1. Projects + playbooks** | `projects`, `playbooks` and stage-aware limits. Lead can fan out tasks. | A sponsor project moves through Discover → Qualify using the current catalog |
| **2. Web Scout + Qualifier** | Source registry, search, fetch and render, extraction into `discovered_events` and claims, scoring | Fresh events appear with source-backed dates. A date change wakes the Lead. |
| **3. Prospector + real Outreach** | Contacts, threads, approvals, executor, Gmail/Graph OAuth, inbound webhook | An approved email is sent and the real reply replans the project with no duplicate effects |
| **4. Campaign Launcher** | Campaign plan, assets, Luma create, scheduled sends and posts, all approval-gated | A host project goes from concept to a live registration page and launch emails |
| **5. Analyst / Learning** | Metrics ingestion, post-event reports, preference updates | The second project for the same client uses learned preferences, and the Lead cites them |

Phases 2 and 3 are where most of the product value lands. They can be built in parallel once Phase 1 has fixed the contracts.

---

## 11. Risks and open decisions

- **Cold outreach compliance.** CAN-SPAM, GDPR and CASL apply once real emails go out. You need an unsubscribe path, a documented consent or legitimate-interest basis per contact, and per-workspace send caps. This needs a legal review before Phase 3 ships.
- **Scraping rights.** Keep the source registry honest. Redistributing scraped data to clients is a separate question from using it internally (already flagged in `next_steps.md`).
- **Deliverability.** Sending from the client's own mailbox is safer than a shared GrowthX domain.
- **Cost control.** Discovery sweeps can quietly burn tokens and fetches. Enforce per-project budgets and show spend in the timeline.
- **Trust.** Keep the existing honesty rules: never claim something was sent, booked or published unless the executor confirmed it, and always label simulated items.
- **Open decisions:**
  1. Which side to pilot first: sponsors or hosts?
  2. Send as the client (OAuth) or from a GrowthX domain?
  3. Which search and enrichment providers to use?
  4. Should one approval be able to cover a whole sequence, or only one message at a time?
