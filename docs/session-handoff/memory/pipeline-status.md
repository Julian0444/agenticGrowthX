---
name: pipeline-status
description: "All milestones M0.1–M5.2 of docs/pipeline-milestones.md are implemented; follow-up fixes on m5.3-openrouter; the whole stack is pushed as branch GrowthX-Ayeman (2026-11-28); open items need real accounts"
metadata:
  node_type: memory
  type: project
  originSessionId: 3a7ca7b0-1dfe-44b0-95a9-409df496e7c5
  modified: 2026-11-28T22:20:47.103Z
---

Every milestone in docs/pipeline-milestones.md is implemented, one commit per stacked local branch (m0.1-baseline-green … m5.2-analyst). Branch `m5.3-openrouter` stacks the follow-up work from live testing on 2026-11-26/27:
- OpenRouter as the agent model provider (Node worker only; Cloudflare still needs Brainbase)
- the map collapsing in production builds
- the `pnpm demo` helper (projects | schedules | sweep | reply | metrics | learn)
- a Start a project button
- OpenRouter output cap raised to 8,000, and truncated tool calls rejected
- the first discovery sweep runs at once
- the brief is saved even while the team runs
- agents get one turn to finish at their tool budget (MAX_TOOL_CALLS 20)

On 2026-11-28 the whole stack was pushed to origin as `GrowthX-Ayeman`, with CLAUDE.md and docs/session-handoff/ for continuing on another device.

The user's local setup: OpenRouter (anthropic/claude-opus-5-5), Exa search and EMAIL_PROVIDER=fake. Keys are in web/.env.local, which is not in git. The first live web sweep found AI Engineer World's Fair 2027, AGNTCon + MCPCon NA and Design Futures Assembly 2027.

Open items that need the user's accounts or decisions, not code:
- the M3.5 manual check (one real email and a real reply; see docs/real-email.md)
- Gmail OAuth, Resend, the inbound webhook domain, a Luma key (needs Luma Plus) and a HubSpot token are all unconfigured
- provider payload shapes are only partly verified
- the legal review of outreach is pending
- the Cloudflare worker has no real email or Luma routes, and no OpenRouter
- the campaign_launched exit criterion is met once every promotion post is decided (fixed 2026-12-08); `pnpm demo learn` still jumps to Learn
- opportunities are not linked to projects
- the brief accepts past date ranges without warning

**Why:** lets a later session, possibly on another machine, pick up without re-deriving progress.
**How to apply:** for new work, branch from GrowthX-Ayeman and read docs/session-handoff/README.md. Before claiming any open item done, check docs/real-email.md and the code. Related: [[growthx-milestone-workflow]], [[demo-login-unverified]]
