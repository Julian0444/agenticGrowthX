# Session handoff: GrowthX-Ayeman

Notes for continuing the Claude Code session that built the multi-agent pipeline on another device. Written on 2026-11-28 from branch `GrowthX-Ayeman`.

## Where things stand

- **Milestones:** all milestones in [`docs/pipeline-milestones.md`](../pipeline-milestones.md), M0.1 through M5.2, are implemented. Each one is a single commit, stacked in order on this branch.
- **Live testing follow-ups:** after the milestones came live testing with OpenRouter and Exa, which produced these fixes:

  | Commit | Change |
  | --- | --- |
  | `33e2709` | OpenRouter as the agent model provider. It only works in the Node worker; Cloudflare still needs Brainbase. |
  | `c9b1571` | The map is no longer collapsed to zero height in production builds. |
  | `041e7e1` | `pnpm demo` helper for the parts with no UI yet (see below). |
  | `7cd6388` | A Start a project button in the plan panel. |
  | `4518132` | OpenRouter output cap raised to 8,000 tokens (`OPENROUTER_MAX_TOKENS`). A truncated tool call now fails clearly. |
  | `efffbaf` | A new project's first web discovery sweep runs at once instead of a week later. |
  | `70e671f` | An edited brief is saved even while the team is running. |
  | `aedb726` | Agents are warned when they near their tool budget. At the limit they get one turn to finish, so staged work isn't lost. |

- **Verification:** at the last full run, typecheck, lint (0 errors), 205 Node tests, `build` and `build:cloudflare` all passed.
- **Live check:** the first live web sweep for a sponsor project in San Francisco, January–July 2027, staged three events: AI Engineer World's Fair 2027, AGNTCon + MCPCon North America, and Design Futures Assembly 2027.

## Update, Dec 8, 2026 (`josh/dev`)

The guided studio is now the home page, and the journey runs end to end on the live model: brief → events → ranking → outreach → organizer reply → feedback brief → Promote → Learn. To review it, read [`docs/demo-build-review.md`](../demo-build-review.md). To present it, use [`docs/demo-script.md`](../demo-script.md).

**What changes in this README:**
- The agents can also run on the direct Anthropic API. Set `ANTHROPIC_API_KEY`, `ANTHROPIC_WORKSPACE_ID` and `ANTHROPIC_MODEL`, and leave `AGENT_MODEL_PROVIDER` and `OPENROUTER_API_KEY` unset.
- `campaign_launched` is now met once a person has decided every promotion post, so projects reach Learn on its own.
- `pnpm demo snapshot save|restore|list <name>` saves and restores a known-good workspace.
- **Reset demo** (top right of the studio) starts an empty workspace.

## Set up on a new device

1. Get the code:

   ```sh
   git fetch origin
   git switch GrowthX-Ayeman
   ```

2. Restore the catalog (from the repo root):

   ```sh
   gunzip -k event-gtm-2026-09-28/scale-expansion-20260928/dataset.sqlite.gz
   ```

3. Create `web/.env.local`. It is not in git, so copy it privately or write it again. Set these variables:

   - `AGENT_MODEL_PROVIDER=openrouter`
   - `OPENROUTER_API_KEY`
   - `OPENROUTER_MODEL`, for example `anthropic/claude-opus-5-5`
   - `SEARCH_PROVIDER=exa`
   - `EXA_API_KEY`
   - `EMAIL_PROVIDER=fake`
   - `EVENT_GTM_DEMO_ENABLED=true`

   `web/.env.example` lists every option.

   To run agents on your Claude Code login with OpenRouter as the fallback, set `AGENT_MODEL_PROVIDER=auto` and point `CLAUDE_CODE_EXECUTABLE` at an installed Claude Code binary. The SDK's own bundled binary is skipped in `web/pnpm-workspace.yaml` because it failed to download reliably. A subscription login is fine for local development, but Anthropic doesn't allow it in products clients use without approval: set `CLAUDE_SDK_USE_API_KEY=true` with an API key there.

4. Install, build and run from `web/`, using Node.js 22.13.0 or later. Use `corepack pnpm` everywhere; pnpm is pinned to 11.8.0.

   ```sh
   corepack pnpm install --frozen-lockfile
   corepack pnpm build
   corepack pnpm start      # app on http://localhost:3010
   corepack pnpm worker     # agents; keep it running
   ```

   Run commands from `web/`. Running them from the repo root makes corepack pick a different pnpm version.

The workspace database (`web/.data/workspace.sqlite`) is not in git. A new device starts with an empty workspace: save a brief, then click **Start a project**.

## Demo helper

These commands cover the parts of the pipeline that have no screen yet. Run them from `web/`.

```sh
corepack pnpm demo projects                 # list projects and their IDs
corepack pnpm demo sweep <projectId>        # Web Scout searches the web for this project now
corepack pnpm demo schedules                # run everything due: sweeps, freshness checks, scheduled sends
corepack pnpm demo reply pricing            # simulate a reply to the last sent email (also: interested, decline, out_of_office, unsubscribe)
corepack pnpm demo metrics <projectId>      # add labelled demo numbers
corepack pnpm demo learn <projectId>        # move to Learn and queue the Analyst
corepack pnpm demo snapshot save <name>     # save the workspace (also: restore <name>, list)
```

## Open items

- **Real email:** the M3.5 manual check hasn't been done: send one real email to a team inbox and get a real reply. See [`docs/real-email.md`](../real-email.md). Gmail OAuth, Resend and an inbound webhook domain are not configured.
- **Luma:** publishing and guest lists need a Luma Plus API key.
- **HubSpot:** meeting metrics need a private app token.
- **Cloudflare:** the worker has no real email or Luma routes, and no OpenRouter.
- **Stages:**
  - Fixed Dec 8: projects reach Learn on their own once every promotion post is decided. `pnpm demo learn` still works as a shortcut.
  - Opportunities are not linked to the project that produced them.
- **Brief:** it accepts a date range that has already passed, with no warning.
- **Demo login:** the Cloudflare demo login is unverified and ungated. The user chose to leave it that way; flag it before real clients use the site.
- **Provider formats:** the payload formats for inbound email, Luma guests and HubSpot were only partly checked against the providers' docs.
- **Compliance:** a legal review of outreach compliance is still pending.

## Claude's notes

[`memory/`](memory/) holds copies of Claude Code's notes from this session: workflow preferences, pipeline status and the demo-login decision. Auto memory is stored per machine and does not sync, so restore it on a new device:

1. Find the notes folder for the repo's path on the new machine: `~/.claude/projects/<encoded-path>/memory/`. `<encoded-path>` is the absolute repo path with every character that isn't a letter or digit replaced by `-`. For example, `C:\Users\you\Downloads\agenticGrowthX` becomes `C--Users-you-Downloads-agenticGrowthX`. Run Claude Code in the repo once, and the parent folder will exist.
2. Copy the four `.md` files from `docs/session-handoff/memory/` into that `memory/` folder.

## The conversation itself

The full conversation lives only on the original machine, as a `.jsonl` transcript under `~/.claude/projects/<encoded-path>/`. It isn't pushed because it holds the whole session, including account details. To bring it over:

1. Copy the file privately.
2. In the repo on the new machine, run `claude --resume <absolute path to the .jsonl>`.

This works but isn't an officially supported flow. Without the transcript, start a new session; `CLAUDE.md` points it at these notes.
