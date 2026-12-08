# GrowthX — your autonomous event team

**Paste your company's website. A team of agents finds the right rooms, plans the right gatherings and turns event opportunities into action.**

- Live: <https://growthx-event-team.mpulitano1701.workers.dev/>

Built at the Startup Speedrun Hackathon (September 28, 2026) for the **Autonomous Organizations** track.

## The idea

Startups spend real money on events, but most of those choices come from stale directories, a sponsor logo wall and a hunch. Doing it properly takes a growth person days: finding the rooms where the buyers actually are, what they really cost, who to talk to, and what to host yourself. Listing events is already a commodity. The value is in deciding what to do, backing it with evidence, and acting on it.

GrowthX hands that job to a team of agents:

1. **You paste your website.** When a Taste API key is configured, the Taste Brand API reads your logo, imagery, palette, typography and audience. Without one, the team works from your brief.
2. **You give a short brief:** a goal, who you want in the room, a city, dates and a budget.
3. **The team gets to work on its own.** Nine agent roles coordinate through persisted tasks. In the app you meet them as four people:

   | In the app | Roles | What they do |
   |---|---|---|
   | **Noa** | Lead, Analyst | Lead delegates the work and asks to advance a project's stage. Analyst writes the post-event report and proposes preferences to remember. |
   | **Atlas** | Scout, Web Scout, Qualifier | Scout searches the research catalog and can only save an opportunity it has inspected. Web Scout searches the live web and records each field with its source. Qualifier computes a fit score and gives its reasons. |
   | **June** | Prospector, Partnerships | Prospector finds sourced contacts. Partnerships drafts outreach and interprets organizer replies so the Lead can replan. |
   | **Ari** | Producer, Campaign | Producer designs an event and writes its editable draft. Campaign plans the promotion and writes its posts. |

   A project moves through seven stages: Intake, Discover, Qualify, Engage, Build, Promote and Learn. The Lead asks to advance; code checks each stage's exit criteria before it does.
4. **You watch, steer and approve.** Every draft is editable, every claim links to its source, and every email, post or event page waits in an approvals inbox.

Two more agents run the course workflow in **Materials**. **Workflow** finds steps the team repeats in its feedback history and, once a person approves and enables that instruction, consolidates the feedback on an invitation draft into a revision brief. **Review** checks the brief after checks in code have run. Only a person resolves a disagreement between comments. See [Workflow and Review agents](docs/course-workflow-review.md).

Nothing irreversible happens without a human. The agents never send email, buy a sponsorship or publish a registration: they can only ask for approval. In course mode, which is on by default, approved actions are simulated and nothing is delivered.

## Repository

| Path | What it holds |
|---|---|
| `web/` | The app: Next.js for local development and `web/cloudflare/` for the Worker build |
| `event-gtm-2026-09-28/` | The research catalog, its evidence and the Python pipelines that built it |
| `docs/` | Product definition, deployment notes and design documents |

## Running it

Requires Node.js 22.13 or later and pnpm 11.8.0.

```sh
# Restore the research catalog once (from the repo root)
gunzip -k event-gtm-2026-09-28/scale-expansion-20260928/dataset.sqlite.gz

cd web
pnpm install --frozen-lockfile
cp -n .env.example .env.local   # keep any existing local credentials
pnpm dev                     # app on http://localhost:3010
pnpm worker                  # agent worker, in a second terminal
```

To use Claude directly for the local project agents and the Materials workflow, set
`AGENT_MODEL_PROVIDER=anthropic` in `web/.env.local`. Set `ANTHROPIC_API_KEY`,
`ANTHROPIC_MODEL` (for example, `claude-haiku-4-5`), and `ANTHROPIC_WORKSPACE_ID`
from the ID column in [Claude Console](https://platform.claude.com/settings/workspaces).
Restart the worker after changing these values. The worker calls Anthropic with
the server's key even when OpenRouter credentials are also present. Keep the key
on the machine running the worker and out of Git.

To deploy to Cloudflare, set `BRAINBASE_API_KEY`, `TASTE_API_KEY` and `SESSION_SECRET` as Wrangler secrets, then run `pnpm deploy` from `web/`.

## Learn more

- [Product definition](docs/product-definition.md) (Spanish) and the original [hackathon brief](HACKATHON_BUILD_BRIEF.md)
- [Workflow and Review agents](docs/course-workflow-review.md) and the [architecture guide](docs/GrowthX-architecture-EN.md)
- [Cloudflare, Brainbase and Taste deployment](docs/cloudflare-brainbase.md)
- [Research catalog](event-gtm-2026-09-28/README.md)

Some UI and utility code (the MapLibre map, date utilities and evidence helpers) was adapted from our earlier open-source project, [GrowthX-for-hackaton](https://github.com/Julian0444/GrowthX-for-hackaton).
