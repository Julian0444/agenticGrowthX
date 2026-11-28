@AGENTS.md

## Continuing the GrowthX-Ayeman session

Work on branch `GrowthX-Ayeman` continues a Claude Code session started on another device. Before starting new work:

1. Read [`docs/session-handoff/README.md`](docs/session-handoff/README.md). It covers project state, setup on a new device, the `pnpm demo` helper and open items.
2. If `~/.claude/projects/<this repo's encoded path>/memory/` has no notes yet, restore them from [`docs/session-handoff/memory/`](docs/session-handoff/memory/). The README explains how.
3. Treat the notes as a snapshot from 2026-11-28. Check the code and `git log` before relying on them.

Working conventions from that session:

- **Branching:** branch new work from `GrowthX-Ayeman`.
- **Commits:** one commit per change, with a short imperative subject.
- **Running commands:** run pnpm as `corepack pnpm` from `web/`.
- **Verify before committing:** run typecheck, lint, test and build, and also `build:cloudflare` when `cloudflare/` or shared server code changes.
- **Secrets:** never commit `web/.env.local` or anything with keys in it.
- **Agent safety rules:**
  - Agents must never hold send, publish or pay credentials.
  - The research catalog stays read-only.
  - Unknown values stay unknown; never fill them with guesses.
