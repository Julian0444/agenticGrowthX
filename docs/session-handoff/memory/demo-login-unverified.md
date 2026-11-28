---
name: demo-login-unverified
description: "GrowthX demo email login (M0.4, 2026-11-25) is unverified and ungated on Cloudflare; user chose to leave it; no milestone replaces it"
metadata:
  node_type: memory
  type: project
  originSessionId: 3a7ca7b0-1dfe-44b0-95a9-409df496e7c5
  modified: 2026-11-25T23:47:03.205Z
---

Since M0.4 (2026-11-25), `/api/auth/demo-login` signs in with an unverified email: anyone typing an address reaches its workspace. Node gates it behind `EVENT_GTM_DEMO_ENABLED` (off in production by default); the Cloudflare worker does not gate it at all. The user explicitly declined adding a gate and chose to keep moving through milestones. No milestone in docs/pipeline-milestones.md replaces it with verified (magic-link) login.

**Why:** user prioritized milestone progress over hardening a demo-only path.
**How to apply:** don't re-propose the gate unprompted, but flag it again before anything that puts real clients on a deployed site (e.g. M3.5 email provider choice is the natural point to add magic links). Related: [[growthx-milestone-workflow]]
