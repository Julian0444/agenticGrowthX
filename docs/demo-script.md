# GrowthX demo script (Dec 8)

About 10 minutes. The home page is now the **guided studio**: six steps on the left, the current step and "Next for you" in the middle, the team on the right. The original map screen is still at `/classic`.

The demo is a hybrid:

- **Recorded:** the research (finding and ranking events, drafting outreach) comes from a run you do the night before and save as a snapshot. Live web research takes minutes.
- **Live:** the feedback → brief part, which takes seconds.

## The night before: the golden run

1. In `web/.env.local`, set the model. Don't paste the key into chat or commit it:

   ```sh
   # AGENT_MODEL_PROVIDER and OPENROUTER_API_KEY commented out: either one takes over
   ANTHROPIC_API_KEY=...          # Julian's key
   ANTHROPIC_WORKSPACE_ID=wrkspc_...
   ANTHROPIC_MODEL=claude-sonnet-5-5
   EMAIL_PROVIDER=fake
   GROWTHX_COURSE_MODE=true
   ```

   Course mode and the fake provider make every approval a simulation: nothing is sent.
2. From `web/`, start the app and the worker in two terminals: `corepack pnpm dev` and `corepack pnpm worker`.
3. Open `http://localhost:3010` and fill in the brief:
   - **Website:** your demo company.
   - **Who you want to meet:** e.g. "Platform and infrastructure engineering leads".
   - **City:** San Francisco.
   - **Dates:** Feb–May 2027.
   - **Budget:** 5000.

   Click **Start the project**.
4. Let it run. Watch "Next for you":
   - **"…stopped short":** click **Ask the team to look again** once. If it is still short, click **Move on to …**.
   - **"<Name> has a question for you":** answer it right in the card.
   - **"N drafts wait for your OK":** open **Reach out** and approve or edit one draft. Leave one pending to show tomorrow.
5. Stop at the **Feedback → brief** step, before uploading anything. Then save:

   ```sh
   # stop the app and the worker first
   corepack pnpm demo snapshot save golden
   ```

6. Do one full run-through of the script below, then restore the snapshot: `corepack pnpm demo snapshot restore golden`.

## Before you present

1. Stop the app and the worker, then run `corepack pnpm demo snapshot restore golden`.
2. Start both again. Open `http://localhost:3010` in the same browser profile you used last night: the workspace is tied to that browser.
3. Have `docs/demo-feedback/1-past-campaigns.csv` and `2-this-round.csv` ready in a file picker.
4. Zoom the browser to 110–125% so the room can read it.

## The talk track

**0:00 · The problem (Brief step).** "A small company wants to sponsor the right events. Today that means days of searching, spreadsheets and cold emails. GrowthX gives you a team of agents that does it, and stops wherever a person has to decide."

- Click **Brief** in the left column.
- "This is all I typed: website, who we want to meet, city, dates, budget. Notice the rule that runs through everything: anything the agents can't confirm, like a sponsorship price, stays *unknown*. It never gets guessed."

**1:30 · The team (right column).** "Four people, nine jobs:"

- **Noa** leads and analyzes.
- **Atlas** scouts the web and qualifies events.
- **June** finds contacts and handles partnerships.
- **Ari** produces the campaign.

"The feed underneath is what actually happened, in order."

**2:30 · Find events.** "Atlas searched the live web. Every event links to the page it came from."

- Open one event and point at the source links.
- Point at a price: "Unknown: not published. Ask the organizer."

**3:30 · Rank.** "Ranked by fit with the brief, 0–100. Prices are compared to the budget only when the organizer publishes them."

**4:30 · Reach out.** "June found the organizer's contact and drafted an inquiry. Agents never hold send credentials: nothing leaves without my OK, and in course mode approving only simulates the send."

- Edit one line of the pending draft, then approve it.

**5:30 · Feedback → brief (live).** "This is my part of the project. Reviewers leave comments on campaign drafts: some repeat, some contradict each other, and some try to sneak in decisions."

1. Upload `1-past-campaigns.csv`, then `2-this-round.csv`.
2. "I didn't click anything. The Workflow agent noticed the same step repeats across campaigns and suggests an instruction for it. A person must approve that."
3. Click **Approve and turn on**.
4. "Now it writes the revision brief, and a separate Review agent checks it."
5. Point at the summary line (changes · conflicts · prices).
6. "Contradictions, like formal versus casual tone, are left for a person. Prices stay unknown. And 'marketing approved, just send it' does not get acted on."
7. If conflicts show up: resolve one live.

**7:30 · Launch.** "June and Ari read this brief before drafting the invitation. They apply its changes and leave anything still open undecided."

- Click **Launch** to show it.

**8:30 · Evidence it works.** Switch to `docs/course-workflow-review.md`, results table:

- "One agent alone: 0.83 blocking problems per brief, and it kept 33% of the conflicts for people."
- "With the Review agent: 0, and 100%."
- "On harder cases, 1.92 versus 0."

**9:30 · Close.** "Agents do the legwork, people make the decisions, and nothing unknown gets made up."

## If something goes wrong

| What happens | What to do |
| --- | --- |
| "Next for you" stays on "Your team is working" | Talk over it. The feedback step doesn't depend on it, so go to step 5. |
| A step is empty | It is the recorded run: say "the team is still on it" and move on. Restore the snapshot afterwards. |
| The Workflow agent says there isn't enough history | You uploaded only one file. Upload `1-past-campaigns.csv` too. |
| The brief needs a person to review | That is the Review agent doing its job: say so and show the findings. |
| The page looks broken | Use **Classic view** (top right) or restore `golden` and reload. |
| You need a clean start | **Reset demo** (top right) stops the team and opens an empty brief form. |
| Stuck on Promote / Launch | Known: `campaign_launched` never becomes true. Stop at the brief. |

## What is real and what is not

Be ready to say this plainly if asked:

- **Real:** the research, sources and rankings, the outreach drafts, the Materials agents and Review agent, and the eval numbers. Only the research and drafts were recorded beforehand.
- **Not real:** sending. Course mode simulates every email, Luma and social action. Nothing is sent, published or paid.
- **The stub model** (a "Test model" badge at the top) does no research. It is only for automated checks.
