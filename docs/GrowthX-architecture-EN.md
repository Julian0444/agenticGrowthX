# How GrowthX works

GrowthX helps a company decide which events to attend or sponsor, or whether to host one of its own. A user gives the team a brief covering audience, location, dates, and budget. The team returns an opportunity the user can inspect, with sources, a reason to pursue it, and a next step. That step might be a draft email asking an organizer about sponsorship. The user decides whether it goes out.

This guide follows the Node application on [`main` at commit `5ecff76`, December 3, 2026](https://github.com/Julian0444/agenticGrowthX/tree/5ecff76e4737358fa50a441a1b5c54ea8d61e65a). The Taste Labs demo preserves an earlier run, described below. The companion guide connects the implementation to the [Multi-Agent Systems course](GrowthX-course-connections-EN.md).

## Follow one sponsorship decision

Suppose a startup has **$5,000** to meet infrastructure buyers in San Francisco. A conference listing gives the team an audience and a date. It says nothing about sponsorship prices. GrowthX can save the listing, flag the missing price, and draft a question for the organizer. The user can check the source and decide whether the opportunity is worth pursuing before anyone makes a commitment.

The user sees a map, event cards, team activity, and an approvals inbox. Two processes support that interface. The **Next.js web application** receives the brief, project updates, and user decisions. The **Node worker** picks up tasks stored in SQLite, runs the assigned role with its allowed tools, and records the outcome. Closing the browser tab leaves the worker free to continue for as long as its process is running. [Web application](https://github.com/Julian0444/agenticGrowthX/tree/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/app) · [Node worker](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/scripts/run-agent-worker.ts) · [Task execution](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/pipeline/task-host.ts)

```mermaid
flowchart TD
    U["Company user"] <--> UI["Next.js interface and API"]
    UI <--> DB[("Workspace SQLite · projects, tasks, drafts")]
    DB --> W["Node worker claims a task"]
    W --> R["Assigned role · model and permitted tools"]
    R --> S["Catalog or web lookup"]
    S --> R
    R --> C["Validate and record the result"]
    C --> DB
    UI --> A["User approves the proposed action"]
    A --> E["Executor checks approval and content"]
    E --> P["Configured provider"]
    E --> DB
```

## Four names in the interface, nine roles in the code

Each task activates one role. The role determines what instructions the model receives and which tools it can call. The interface groups the nine roles under four names so users can follow the work. Atlas, for instance, might appear twice in one investigation, first looking up an event and later scoring its fit. [Team names and role mapping](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/contracts/agent-activity.ts) · [Role definitions and tools](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/agents/roles.ts)

| Team member | Roles | What they contribute |
| --- | --- | --- |
| **Noa** | Lead, Analyst | The Lead assigns tasks, reviews findings, proposes stage changes, and asks the user for missing decisions. The Analyst prepares a report and records preferences that future projects can use. |
| **Atlas** | Scout, Web Scout, Qualifier | The Scout searches the research catalog. The Web Scout finds pages and extracts facts with sources. The Qualifier calls a scoring tool and explains why an event is worth pursuing or setting aside. |
| **June** | Prospector, Partnerships | The Prospector finds a contact channel and records where it came from. Partnerships drafts the message and interprets replies received by the system. |
| **Ari** | Producer, Campaign | The Producer develops an event concept and drafts its page. The Campaign role prepares a promotion calendar and materials for review. |

The **executor** is application code. Once an approval request exists, it can check whether an external action is authorized. This allows June to draft an email while the user retains control over its recipient and exact content.

## Who chooses the next step?

Every project has a goal, a budget, a current stage, and a versioned *playbook*. A new project uses `sponsor-v6` to sponsor an existing event or `host-v6` to run an event of its own. The playbook defines the roles allowed at each stage and the facts that must be on record before the project can advance. Within those rules, the Lead chooses the next task. [Playbooks and exit criteria](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/pipeline/playbooks.ts) · [Project API](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/pipeline/project-api.ts)

| Stage | What GrowthX checks |
| --- | --- |
| 1. Intake | The brief specifies an audience, geography, and date window. A hosted event also needs a format or expected audience size. |
| 2. Discover | A sponsorship project needs at least three candidate events with evidence beyond the brief. Historical events and the company's own event proposals do not count. A host project needs a proposed event concept. |
| 3. Qualify | A sponsorship project needs at least one planned or active opportunity, a decision to attend, sponsor, or speak, and a fit score of at least 60 out of 100. A host project needs an event concept selected for planning. |
| 4. Engage | Partnerships must have recorded an outreach draft or interpreted an organizer's reply. A draft can satisfy this check before any email goes out. |
| 5. Build | A completed Producer task must have a draft linked to its opportunity. |
| 6. Promote | The Campaign role can prepare promotional materials. In this revision, the automatic exit check `campaign_launched` always returns false. |
| 7. Learn | The Analyst has tools to review results and record preferences. Automatic advancement from Promote is unfinished. A user can move the project to another stage manually. |

The Lead can queue several assignments in one decision, up to the stage limit. The Node worker processes one task at a time. Once a specialist saves a relevant result, the system can queue a Lead review if the stage still has capacity. Work requested directly from an event card reports back to the user. [Delegation and follow-up](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/agents/runtime.ts) · [Stage-limit tests](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/tests/stage-limits.test.ts)

## What happens inside one task?

1. **The worker claims the task.** A time-limited lease identifies the worker responsible. It receives the objective, the brief version, the associated opportunity, and relevant prior results. If the worker stops, its lease can expire and the system can return the task to the queue, up to a retry limit.
2. **The model calls tools.** The model requests an operation. The program validates the arguments, runs the tool, and returns the result to the model. This is how a Scout can inspect evidence before saving an opportunity. The standard loop allows up to 16 model rounds, and roles have individual tool-call budgets.
3. **The program commits the result.** The role returns structured findings, blockers, and a suggested next action. The program checks the lease and brief version, then applies the pending project changes in a transaction.
4. **The system handles a changed brief or a missing decision.** If the user changes the city or budget while the task is running, the system keeps the old result in history and discards its pending changes. If the team needs the user's input, the Lead can leave a question. The response starts work again.

In `auto` mode, the runtime first tries the Claude Agent SDK. Depending on configuration, it can fall back to OpenRouter or the Anthropic API. Certain provider failures trigger a fresh attempt with another provider. The Claude adapter exposes GrowthX tools through an in-process Model Context Protocol (MCP) server. For tests, a stub model returns scripted decisions. [Agent runtime](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/agents/runtime.ts) · [Leases and transactions](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/workspace/repository.ts) · [Model providers](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/agents/model-providers.ts) · [Claude MCP adapter](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/agents/claude-sdk-client.ts) · [User questions](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/pipeline/questions.ts)

## From a source to a recommendation

GrowthX uses two databases. The **research catalog** opens in read-only mode and holds previously collected event records and sources. The **workspace database** holds versioned briefs, projects, tasks, opportunities, newly discovered sources, drafts, contacts, approvals, and activity. Every project belongs to a workspace. A user can reopen an opportunity and trace a past decision to the evidence available at the time. [Research catalog](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/dataset-repository.ts) · [Workspace database](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/workspace/database-driver.ts) · [Session access](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/workspace/session.ts)

The catalog Scout must search for a candidate and read its evidence before saving it. The Web Scout can look up dates, locations, or prices online. GrowthX keeps track of where each fact came from and can record disagreement between sources. An organizer's description might establish who attends a conference while leaving the availability and price of sponsorship open. [Discovery and source handling](https://github.com/Julian0444/agenticGrowthX/tree/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/discovery) · [Web Scout tests](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/tests/web-scout.test.ts)

The Qualifier's scoring tool starts with four weights. Audience and topic fit account for **40%**, geography **25%**, dates **20%**, and cost **15%**. If the price is unknown, the tool leaves cost out of the calculation. Missing audience, location, or date information pulls the score toward a neutral 50. A known cost above budget caps the score at 55. For the startup in our example, a confirmed $7,000 sponsorship would therefore fall below the 60-point threshold through this scoring path.

The Lead's `proposePlan` tool can also supply a fit score. When explaining a score shown in the interface, check which role and tool saved it. The score ranks candidates. The business value of attending an event would require separate evidence. [Fit calculation](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/pipeline/scoring.ts) · [Lead planning path](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/agents/runtime.ts) · [Qualifier tests](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/tests/qualifier.test.ts)

## From a draft to an email

Once the team identifies a contact, Partnerships can prepare the email and request approval. If the recipient is still unknown, it can leave a private draft. For our $5,000 brief, June might ask which packages are available and what each costs. The user can inspect the proposed text, recipient, and sending account.

Approval binds the request to a hash of its content. At execution time, the program checks the approval status, expiration, schedule, and whether the draft still matches the approved version. For email, it also checks suppressed recipients and the daily sending limit. Editing the content requires fresh approval. Repeating an execution request returns the existing execution record. If the process crashes during the provider call, the record can remain in progress and the actual delivery may need to be checked with the provider.

The application includes Gmail and Resend adapters and a fake provider. The project documentation lists a full round trip through a real mailbox as a pending manual check. The executor also supports event publishing through Luma. For social media, it prepares copy for a person to post. [Approval decisions](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/executor/api.ts) · [Execution checks](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/lib/server/executor/executor.ts) · [Email integrations and verification status](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/docs/real-email.md)

## What the Taste Labs demo shows

Opening `/demo` loads a prepared Taste Labs workspace with archived Brainbase results from September 28. It includes two proposed events the company could host and FLOCK, a sponsorship lead with a draft inquiry. Some descriptions were edited for presentation. The hosted version uses Cloudflare Workers and a Durable Object for storage and alarms. It shares task-execution code with Node, and the two versions have different feature sets. The nine roles and seven stages described above refer to the Node application on `main`. [Demo contents and provenance](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/docs/prepared-demo.md) · [Cloudflare implementation](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/web/cloudflare/worker.ts) · [Developer context](https://github.com/Julian0444/agenticGrowthX/blob/5ecff76e4737358fa50a441a1b5c54ea8d61e65a/CONTEXT.md)

To explain the architecture in class, follow one opportunity across three records. Show the source that justified selecting it, the task assigned to the specialist, and the email draft awaiting approval. Those records let the audience see what the system learned, who chose the next step, and which decision still belongs to the user.
