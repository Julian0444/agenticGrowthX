---
name: growthx-milestone-workflow
description: "How the user wants GrowthX pipeline milestones run - continuous, no approval stops, one local commit per milestone on stacked branches, final summary with undone/challenges"
metadata:
  node_type: memory
  type: feedback
  originSessionId: 3a7ca7b0-1dfe-44b0-95a9-409df496e7c5
  modified: 2026-11-26T21:24:02.961Z
---

The user works through docs/pipeline-milestones.md. Since 2026-11-26 (after M2.4) they said: keep going through the next milestones without waiting for approval, and at the end give one summary per milestone plus what is undone / the challenges each faces. Each milestone still gets its own local branch stacked on the previous one (m2.4-freshness → m2.5-... ) with a single commit; nothing is pushed. Run default verification plus `build:cloudflare`, and also typecheck `cloudflare/` separately (root tsconfig excludes it; a scratch tsconfig with typeRoots pointing at web/node_modules works). pnpm is invoked as `corepack pnpm`.

**Why:** the plan says one milestone = one PR; the user wants throughput and a consolidated report instead of per-milestone check-ins.
**How to apply:** proceed milestone to milestone; when the plan leaves a choice, pick the plan's stated default and record it for the final summary rather than blocking. Steps needing real external accounts (OAuth, live email, Luma) get built against fake providers and flagged as undone. Related: [[demo-login-unverified]]
