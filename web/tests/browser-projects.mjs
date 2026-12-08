// Browser check for projects (M1.5): create a sponsor project in the real UI
// and watch it reach Discover. Needs a running server and a stub worker that
// share one workspace database:
//
//   export EVENT_GTM_WORKSPACE_PATH=/tmp/growthx-browser.sqlite AGENT_MODEL_PROVIDER=stub EVENT_GTM_DEMO_ENABLED=true
//   pnpm build && pnpm start          # terminal 1
//   pnpm worker                       # terminal 2, same environment
//   pnpm test:browser                 # terminal 3
//
// The stub model does no research; it only advances a stage whose exit
// criteria are met. Screenshots land in test-results/.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

const origin = process.env.EVENT_GTM_BASE_URL || 'http://localhost:3010';
await mkdir('test-results', { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const runtimeErrors = [];
page.on('pageerror', error => runtimeErrors.push(error.message));

try {
  // A fresh visitor: website, then the brief, then the plan view.
  await page.goto(`${origin}/classic`);
  await page.getByLabel('Your company website').fill('example.com');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Who’s in the room?').fill('Platform engineering leads at Series B–D startups');
  await page.getByRole('button', { name: /Create my event plan|Opening your plan/ }).click();
  await page.getByRole('heading', { name: 'Your event plan.' }).waitFor();

  const workspace = await page.evaluate(async () => (await fetch('/api/workspace', { cache: 'no-store' })).json());
  assert.equal(workspace.provider, 'stub', 'start the server with AGENT_MODEL_PROVIDER=stub so no live model is called');

  // New project: sponsor, goal and budget.
  await page.getByRole('button', { name: /^Projects/ }).click();
  const sheet = page.getByRole('dialog', { name: 'Your projects' });
  await sheet.getByRole('heading', { name: 'Your projects.' }).waitFor();
  await sheet.getByRole('button', { name: 'Sponsor events' }).click();
  assert.equal(await sheet.getByRole('button', { name: 'Sponsor events' }).getAttribute('aria-pressed'), 'true');
  await sheet.getByLabel('Goal').fill('Sponsor 3 AI infrastructure events in SF in Q1');
  await sheet.getByLabel('Budget · USD').fill('15000');
  await page.screenshot({ path: 'test-results/projects-new.png' });
  await sheet.getByRole('button', { name: 'Create project' }).click();
  await sheet.waitFor({ state: 'detached' });

  // The stage bar appears at Intake and the stub Lead moves the project to Discover.
  const stageBar = page.getByRole('region', { name: 'Project stage' });
  await stageBar.waitFor();
  assert.match(await stageBar.innerText(), /Sponsor project/);
  await stageBar.locator('[data-stage="discover"]').waitFor({ timeout: 45_000 });
  assert.match(await stageBar.innerText(), /Stage 2 of 7/);
  assert.match(await stageBar.innerText(), /0 candidate events with source evidence; 3 needed\./);
  assert.equal(await stageBar.locator('.tg-stage-track > li[data-state="done"]').count(), 1);
  await page.screenshot({ path: 'test-results/projects-discover.png' });

  // The project appears in the list, in focus, at Discover.
  await stageBar.getByRole('button', { name: 'All projects' }).click();
  const list = page.getByRole('dialog', { name: 'Your projects' });
  const row = list.locator('.tg-project-row[aria-pressed="true"]');
  assert.match(await row.innerText(), /Discover · Stage 2 of 7/);
  await page.keyboard.press('Escape');
  await list.waitFor({ state: 'detached' });

  // The timeline, filtered to this project, records the stage move.
  await page.getByRole('button', { name: /Your crew/ }).click();
  const crew = page.getByRole('dialog', { name: 'Your event team' });
  assert.equal(await crew.getByRole('button', { name: 'This project' }).getAttribute('aria-pressed'), 'true');
  await crew.getByText('The project moved from intake to discover.').waitFor();
  assert.equal(await crew.locator('[data-kind="run.created"]').count() >= 1, true);
  await crew.getByText('Stub model · no research').waitFor();
  await page.screenshot({ path: 'test-results/projects-timeline.png' });
  // Everything includes the earlier, project-less plan run as well.
  await crew.getByRole('button', { name: 'Everything' }).click();
  await page.keyboard.press('Escape');

  // The focused project survives a reload.
  await page.reload();
  await page.getByRole('region', { name: 'Project stage' }).locator('[data-stage="discover"]').waitFor();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('region', { name: 'Project stage' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/projects-mobile.png' });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'mobile viewport must not overflow horizontally');
  assert.deepEqual(runtimeErrors, [], 'browser runtime errors');
  console.log('Browser projects check passed: new sponsor project, stage bar at Discover, project list, project-filtered timeline, reload and mobile.');
} finally {
  await browser.close();
}
