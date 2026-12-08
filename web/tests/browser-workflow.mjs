// Browser check for the Workflow and Review agents with the stub model: upload
// feedback history from two earlier campaigns and this campaign's feedback,
// ask the Workflow agent for repeated steps, approve and enable the suggestion
// as a person, then run it and see the reviewed revision brief. Needs the same
// running server and stub worker as the other browser checks (see AGENTS.md).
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

const history = [
  'round,author,draft,campaign,comment',
  '1,Maya,invite v1,Spring summit,Merge the duplicate comments from Slack and email into one list.',
  '1,Leo,invite v1,Fall meetup,Merge the duplicate comments from the thread before revising.',
].join('\n');
const current = [
  'round,author,draft,comment',
  '1,Ana,invite v1,Put the venue address on its own line.',
  '1,Sam,invite v1,Mention that the workshop price is still pending.',
].join('\n');

try {
  await page.goto(`${origin}/classic`);
  await page.getByLabel('Your company website').fill('example.com');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Who’s in the room?').fill('Platform engineering leads at Series B–D startups');
  await page.getByRole('button', { name: /Create my event plan|Opening your plan/ }).click();
  await page.getByRole('heading', { name: 'Your event plan.' }).waitFor();

  await page.getByRole('button', { name: /^Projects/ }).click();
  const sheet = page.getByRole('dialog', { name: 'Your projects' });
  await sheet.getByRole('button', { name: 'Sponsor events' }).click();
  await sheet.getByLabel('Goal').fill('Sponsor 2 AI events in SF in Q1');
  await sheet.getByLabel('Budget · USD').fill('12000');
  await sheet.getByRole('button', { name: 'Create project' }).click();
  await sheet.waitFor({ state: 'detached' });

  await page.getByRole('button', { name: 'Materials' }).click();
  const dialog = page.getByRole('dialog', { name: 'Materials' });
  await dialog.getByRole('heading', { name: 'Feedback to revision brief.' }).waitFor();
  const nextStep = dialog.getByRole('region', { name: 'Next step' });
  await dialog.locator('input[type=file]').setInputFiles({ name: 'history.csv', mimeType: 'text/csv', buffer: Buffer.from(history) });
  await dialog.getByText('Saved history.csv.').waitFor();
  await dialog.locator('input[type=file]').setInputFiles({ name: 'this-round.csv', mimeType: 'text/csv', buffer: Buffer.from(current) });
  await dialog.getByText('Saved this-round.csv.').waitFor();
  await dialog.getByRole('status').filter({ hasText: /✓ Uploaded this-round\.csv: \d+ comments? added/ }).first().waitFor();

  // One next step at a time; nothing can be written before a person approves.
  assert.equal(await nextStep.getByRole('button', { name: /Write revision brief/ }).count(), 0, 'nothing runs before approval');
  await nextStep.getByRole('button', { name: 'Find repeated steps' }).click();
  await nextStep.getByText(/^Your team repeats this step/).waitFor({ timeout: 60_000 });
  await nextStep.getByText(/Seen in [23] separate campaigns/).waitFor();
  assert.equal(await nextStep.getByRole('button', { name: /Write revision brief/ }).count(), 0, 'suggested but not approved');

  await nextStep.getByRole('button', { name: 'Approve and turn on' }).click();
  await nextStep.getByRole('button', { name: 'Write revision brief' }).click();
  await nextStep.getByText('Checked by the Review agent: passed').waitFor({ timeout: 60_000 });
  assert.match(await nextStep.innerText(), /Put the venue address on its own line/);
  await page.screenshot({ path: 'test-results/workflow-brief.png' });

  // Any reached step can be reopened, and feedback can be added mid-flow.
  await nextStep.getByRole('button', { name: '+ Add feedback' }).click();
  const earlier = dialog.getByRole('region', { name: 'Earlier step' });
  await earlier.getByRole('heading', { name: 'Add more feedback' }).waitFor();
  await earlier.getByRole('button', { name: 'Back to the next step' }).click();
  await dialog.getByRole('list', { name: 'Steps' }).getByRole('button', { name: /The step your team repeats|Approve the repeated step/ }).click();
  await earlier.getByRole('heading', { name: 'The step your team repeats' }).waitFor();
  await earlier.getByRole('button', { name: 'Back to the next step' }).click();
  await nextStep.waitFor();

  // Disable stops it from running again, and the next step says how to restore it.
  await dialog.locator('details > summary').filter({ hasText: 'Instructions and history' }).click();
  const automation = dialog.getByRole('region', { name: 'Automation' });
  await automation.getByText('approved · on for this project').waitFor();
  await automation.getByRole('button', { name: 'Disable' }).click();
  await automation.getByText(/^disabled/).waitFor();
  await nextStep.getByText('The approved instruction is turned off').waitFor();
  assert.equal(await nextStep.getByRole('button', { name: /Write/ }).count(), 0);

  // Start over archives the flow (nothing is deleted) and returns to step 1.
  await dialog.getByRole('button', { name: 'Start over' }).click();
  await dialog.getByRole('alertdialog', { name: 'Start over' }).getByText(/Nothing is deleted/).waitFor();
  await dialog.getByRole('button', { name: 'Yes, start over' }).click();
  await nextStep.getByText('Start by adding feedback').waitFor();
  assert.match(await dialog.locator('details > summary').filter({ hasText: /^Feedback/ }).innerText(), /0 comments/);

  assert.deepEqual(runtimeErrors, []);
  process.stdout.write('Workflow browser check passed: suggestion with evidence, approved and enabled by a person, revision brief reviewed, disable stops it, start over archives the flow.\n');
} finally {
  await browser.close();
}
