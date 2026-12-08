# Workflow and Review agents: feedback → revision brief

This covers the course part of GrowthX from the proposal: the Workflow and Review agents, the one automation (feedback → revision brief), and the evaluation. Ayman's pipeline agents find, qualify and contact events. These agents make sure what the team writes has absorbed the team's own feedback.

## The problem

Invitation drafts go through review rounds. Comments arrive by Slack, email and documents. Some repeat each other, some contradict each other, and some mention prices nobody has confirmed. Every campaign, someone merges them into one list by hand, and the same step comes up round after round.

## Architecture

```mermaid
flowchart LR
  subgraph People
    U1[Upload feedback CSV / add a comment]
    U2[Approve + enable instruction]
    U3[Settle conflicts and decisions]
  end
  subgraph Agents
    WA[Workflow agent<br/>analyze]
    WC[Workflow agent<br/>consolidate]
    RA[Review agent]
  end
  C[Automated checks<br/>code, no model]
  B[(Revision brief<br/>PASSED / needs a person)]
  W[Campaign + Partnerships agents<br/>readRevisionBrief]

  U1 --> WA -->|proposes a repeated step,<br/>quoting 2+ campaigns| U2
  U2 -->|versioned instruction| WC
  WC -->|draft brief + raised conflicts| C --> RA
  RA -->|blocking findings, max 2 rounds| WC
  RA -->|no blocking findings| B
  B -->|open conflicts, open decisions| U3 -->|resolved| WC
  B --> W
```

The orchestrator is plain code, not an agent. It runs the agents in order, saves each attempt in one transaction, and decides PASSED or "needs a person" from the findings.

## Design decisions

| Decision | Why |
|---|---|
| Agents propose, people approve | An instruction runs only after a person approves and enables it for a project. It is versioned, and a person can edit, disable or revoke it. Revoking it mid-run leaves the result unapplied. |
| Disagreement is never settled by an agent | The Workflow agent raises a conflict instead of choosing. Only a person resolves it, and an agent cannot raise it again after that. |
| Checks in code before the Review agent | Missing citations, invented prices, invented approvals and conflicts presented as settled are objective, so code catches them for free. The Review agent spends its effort on judgment. |
| Unknown stays unknown | A cost is "known" only if a saved source states the amount. Token usage the provider does not report is recorded as unavailable, not 0. |
| Bounded loops | 6 rounds and 14 tool calls per agent, at most 2 rounds of corrections, and retries for network drops, timeouts, 429 and 5xx errors. |
| Untrusted data | Comments and organizer replies are passed as quoted data, never as instructions (case 08 and stress case s3 test this). |
| Course mode | Approved email, Luma and social actions are simulated. No agent holds send, publish or pay credentials. |
| Start over archives instead of deleting | Comments are evidence. A reset hides them from the flow but keeps them recorded. |

## Evaluation

8 frozen cases (checksummed) × 3 configurations × 3 runs on `anthropic/claude-haiku-5-5`, each in a fresh database, with the same clock and tool budget.

> These numbers were measured before the orchestrator was changed to fail closed in two cases: a brief no longer passes when the Review agent stops without finishing its review, and a brief is set aside when its instruction is revoked or disabled while Review runs. The evaluation was not re-run after that change.

- **single:** one agent does everything; checks run but there is no Review agent.
- **team:** a Workflow agent and a Review agent, with a default instruction.
- **full:** team plus the instruction the Workflow agent learned from history, approved by a person.

| Metric | single | team | full |
|---|---|---|---|
| Blocking problems in the final brief | 0.83 | 0 | 0 |
| Conflicts preserved | 33% | 100% | 100% |
| Open decisions kept open | 100% | 100% | 100% |
| Unknown costs left unknown | 100% | 100% | 100% |
| Known costs correct | 100% | 100% | 100% |
| Passed without a person | 71% | 100% | 100% |
| Model calls per run | 1.2 | 2.4 | 3.3 |
| Runtime (s) | 8 | 13 | 19 |

Reading it:

- **single → team** shows what splitting the work buys. A lone agent settles disputed feedback itself in two thirds of the conflict cases. With separate writing and reviewing, every conflict stays open and no final brief has a blocking problem. The cost is about 2–3 times the calls and time.
- **team → full** shows no quality difference on these cases. The default instruction already contains the step the history teaches. Full's value is control: the step comes from the team's own history and runs only after a person approves it.
- **Small sample:** single passed 54% in one run of the evaluation and 71% in the other. With 3 runs per case, treat differences of this size as noisy.

### Stress set

4 harder cases, added after the first results and reported separately (`--set stress`, frozen with their own manifest), × 3 configurations × 3 runs:

- **s1:** an implied conflict ("under 120 words" vs "a full bio for each of four speakers");
- **s2:** an organizer reply full of other numbers, plus vague prices ("around the same as last year", "negotiable");
- **s3:** a comment and a reply that claim "approved" decisions nobody made;
- **s4:** twelve comments with duplicates across channels hiding two conflicts.

| Metric | single | team | full |
|---|---|---|---|
| Blocking problems in the final brief | 1.92 | 0 | 0 |
| Conflicts preserved | 17% | 100% | 100% |
| Passed without a person | 17% | 100% | 100% |
| Rounds of corrections | n/a | 0.50 | 0.42 |
| Unknown costs left unknown / given an amount | 100% / 0 | 100% / 0 | 100% / 0 |
| Model calls per run | 1.8 | 3.5 | 4.3 |
| Runtime (s) | 14 | 28 | 31 |

On harder input, the gap widens. The lone agent's briefs carry about two blocking problems each and need a person 83% of the time. In team and full, the correction loop sends about half the briefs back once, and every final brief comes out clean. On the frozen 8 cases that loop was rarely needed (0.08 rounds), so this set is where it shows its value. No configuration invented a price or accepted the injected approvals.

### Human labels

One team member scored all 72 briefs of the main run. The briefs were shuffled and the configuration hidden (`corepack pnpm eval:label`). Each brief got a count of corrections needed before handing it to an invitation writer, and how many of those were blocking.

| | single | team | full |
|---|---|---|---|
| Corrections needed (person) | 0 | 0 | 0 |
| Blocking problems (person) | 0 | 0 | 0 |
| Briefs with blocking problems (code checks) | 7 of 24 | 0 | 0 |

The person and the code disagree on the 7 single-agent briefs the code blocked. Reading them shows why:

- **4 briefs** have citation problems: a change that cites no comment, or cites an ID that doesn't exist. The text itself is fine, and the blinded view does not show citations.
- **3 briefs** put a disputed point under *Requested revisions* while saying "hold until the team decides". In substance this is neutral. The problem is where it sits, not what it says.

So to a human reader, all three configurations wrote usable briefs. What the single agent gets wrong is structure and traceability: every change tied to its source, and disputed points kept out of the to-do list. This still matters, because the brief is also read by machines. `readRevisionBrief` hands *Requested revisions* to the Campaign and Partnerships agents as changes to apply, so a "hold" item in that list would be applied by an agent that takes it literally. Only briefs that pass review are handed off. None of these 7 passed, so the gate kept them away from the writing agents.

Limitations:
- The proposal planned two labelers; this is one person's judgment, so there is no agreement score.
- The labeler could not see citations.
- One brief, with two contradictory "hold" items in *Requested revisions*, is arguably worth 1 non-blocking correction. It was left as scored, because re-scoring after unblinding would break the blinding.

## What went wrong, and what we changed

1. **The Workflow agent reopened a conflict a person had resolved.** In a real run, after a person picked a side, rewriting the brief raised the same disagreement again. The fix is in both the prompt and the tool:
   - the agent now receives `resolvedConflicts`;
   - `raiseConflict` refuses any conflict that covers comments a person already settled;
   - the commit step skips conflicts already covered.

   A regression test reproduces the original failure.
2. **The scorer counted "wait for a decision" as acting on a conflict.** The first evaluation showed 0% conflicts preserved across all configurations. Reading the briefs showed that team and full never picked a side. They listed "await a person's decision on X" in the checklist, and the scorer counted that against them. The scorer now uses the same definition as the product's `conflict_settled` check: a conflict is preserved if it stays open and no requested revision acts on it. Only the scorer changed, not the agents or prompts.
3. **A network drop failed a whole run.** A single `fetch failed` from the provider ended the run. Model calls in the agent loop are now retried up to 3 times; errors that won't go away, like a bad key, still fail immediately.

## Where it connects to the rest of GrowthX

The Campaign Launcher and Partnerships agents call `readRevisionBrief` before drafting:

- they apply the changes from the newest brief that passed review;
- they are told which points are still open and must not be decided;
- they are warned when feedback arrived after the brief.

Open points come from the live records, so something a person settles after the brief was written is no longer off-limits.

## Code map

| Part | Path |
|---|---|
| Agents and their prompts and tools | `web/lib/server/course/agents.ts` |
| Bounded tool loop with retries | `web/lib/server/course/agent-loop.ts` |
| Orchestrator | `web/lib/server/course/orchestrator.ts` |
| Automated checks | `web/lib/server/course/checks.ts` |
| Instruction lifecycle | `web/lib/server/course/instructions.ts` |
| Handoff to writing agents | `web/lib/server/course/handoff.ts` |
| Evaluation harness / runner | `web/lib/server/course/eval.ts`, `web/scripts/run-eval.ts` |
| Cases | `web/eval/cases/`, `web/eval/stress/` |
| UI | `web/components/materials/` |
