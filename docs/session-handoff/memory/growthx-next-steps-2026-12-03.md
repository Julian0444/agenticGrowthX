---
name: growthx-next-steps-2026-12-03
description: "Where Josh's GrowthX work stands (updated 2026-12-04) and what is left before the presentation and report"
metadata:
  node_type: memory
  type: project
  originSessionId: bc5491c1-a0d3-4c52-914f-f12093f8e6aa
  modified: 2026-12-05T07:38:36.422Z
---

As of 2026-12-07, PR #3 (`josh/dev` from Josh's fork) was MERGED into to Julian0444/agenticGrowthX `main` (Ayman merges there; upstream `dev` is stale).

It contains:
- retries in the course agent loop;
- the conflict scorer fix;
- the stress eval set (`--set stress`);
- the `readRevisionBrief` handoff to the Campaign and Partnerships agents;
- the write-up `docs/course-workflow-review.md`.

Real Haiku eval results are in the doc. Key point: team and full both include the Review agent. Full differs only by using the person-approved learned instruction, so team and full tie on quality; full's value is control.

Decisions on 2026-12-07 for the Dec 8 presentation (20–25 min, live demo + Julian's slides): real agents (OpenRouter Haiku + Tavily), present with one labeler as a stated limitation, Julian updates his own stale course-connections doc, Ayman's open items (real email, Luma, Learn stage) are out of scope (proposal forbids sending/publishing).

Earlier left-to-do list:
- human labels: Josh plus one teammate score `web/eval-results/haiku-2026-12-04-v2/labels.csv`, then run `eval:labels`;
- demo rehearsal (keep a stub fallback);
- optional: a main-screen status signal, Noa asking the user when a stage is stuck, the past-events rule.

SSH push to GitHub failed on 2026-12-04 because the agent had no keys loaded. Pushing via the gh credential helper over HTTPS worked.

**Why:** The report is due Thursday of finals week (Dec 2026). Josh wants contributions he can present at length.
**How to apply:** Check `git log` and the PR state first. See [[growthx-course-proposal]] and [[prefer-simple-git-on-teammate-branch]].
