// Browser check for the guided studio (the home page): fill in the brief,
// start a sponsor project, open each journey step, then upload the rehearsal
// feedback and watch the Materials agents run on their own until the brief
// passes review. Same setup as the other browser checks (stub model, a server
// and a worker on one workspace database). Screenshots land in test-results/.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const origin = process.env.EVENT_GTM_BASE_URL || 'http://localhost:3010';
const feedback = name => fileURLToPath(new URL(`../../docs/demo-feedback/${name}`, import.meta.url));
await mkdir('test-results', { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
const runtimeErrors = [];
page.on('pageerror', error => runtimeErrors.push(error.message));

try {
  await page.goto(origin);
  await page.getByLabel('Company website').waitFor({ timeout: 60000 });
  await page.getByLabel('Company website').fill('acme.dev');
  await page.getByLabel('Who you want to meet').fill('Platform engineering leads');
  await page.getByLabel('From', { exact: true }).fill('2020-01-01');
  await page.getByLabel('To', { exact: true }).fill('2099-05-31');
  await page.getByRole('button', { name: 'Start the project' }).click();
  await page.getByText(/start date is in the past/).waitFor();

  const from = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  await page.getByLabel('From', { exact: true }).fill(from);
  await page.getByRole('button', { name: 'Start the project' }).click();
  const next = page.getByRole('region', { name: 'Next for you' });
  await next.waitFor({ timeout: 60000 });
  // The stub does no research, so Discover stops short and says how to go on.
  await next.getByRole('heading', { name: /stopped short/ }).waitFor({ timeout: 60000 });
  assert.ok(await next.getByRole('button', { name: 'Ask the team to look again' }).isVisible());
  await page.screenshot({ path: 'test-results/studio-start.png', fullPage: true });

  const steps = page.getByRole('navigation', { name: 'Project steps' });
  for (const [name, heading] of [['Brief', 'Brief'], ['Rank', 'Rank'], ['Reach out', 'Reach out'], ['Promote', 'Promote'], ['Feedback', 'Feedback → brief']]) {
    await steps.getByRole('button', { name: new RegExp(name) }).click();
    await page.getByRole('heading', { level: 2, name: heading, exact: true }).waitFor();
  }

  await page.locator('.tg-add-upload input[type=file]').first().setInputFiles(feedback('1-past-campaigns.csv'));
  await page.getByText(/Uploaded 1-past-campaigns.csv/).first().waitFor({ timeout: 30000 });
  await page.locator('.tg-add-upload input[type=file]').first().setInputFiles(feedback('2-this-round.csv'));
  await page.getByText(/Uploaded 2-this-round.csv/).first().waitFor({ timeout: 30000 });
  // No click: the Workflow agent looks for the repeated step by itself.
  await page.getByRole('button', { name: 'Approve and turn on' }).click({ timeout: 90000 });
  // No click again: the brief is written and reviewed by itself.
  const summary = page.locator('.tg-brief-summary').first();
  await summary.waitFor({ timeout: 90000 });
  assert.match(await summary.innerText(), /\d+ changes?/);
  await page.getByText('The brief is ready').waitFor();
  await page.screenshot({ path: 'test-results/studio-brief.png', fullPage: true });
  assert.deepEqual(runtimeErrors, []);
  console.log('Studio check passed: brief form, journey steps and Materials autopilot.');
} finally {
  await browser.close();
}
