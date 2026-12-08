---
name: prefer-simple-git-on-teammate-branch
description: "User prefers pulling a teammate's branch and working on top of it over rebuilding/force-pushing branches; wants to understand teammate code first"
metadata:
  node_type: memory
  type: feedback
  originSessionId: 5d769d91-1d21-411f-a552-db8421f5fd0f
  modified: 2026-12-03T20:56:47.584Z
---

When integrating with a teammate's branch (e.g. `GrowthX-Ayeman`), pull it locally and branch off it (`josh/dev`); don't propose rebuilding or force-pushing the user's old branches.

**Why:** User rejected a plan to rebuild `growthx-josh` on Ayman's branch: "Cant i just pull it into the repo and work on whatever needs improvement... i also need to understand what ayeman has built."
**How to apply:** Choose the simplest git workflow; before changing a teammate's code, give the user a walkthrough of what it does. See [[growthx-course-proposal]].
