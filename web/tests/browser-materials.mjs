// Browser check for materials: upload a feedback CSV into a project, flag two
// contradicting comments as a conflict, and resolve it as a person. Needs the
// same running server and stub worker as the other browser checks (see AGENTS.md).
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

const csv = [
  'round,author,draft,campaign,comment',
  '1,Maya,invite v1,Spring summit,"Shorten the intro, it buries the date."',
  '1,Leo,invite v1,Spring summit,Keep the long intro; sponsors liked the story.',
  '2,Maya,invite v2,Spring summit,Put the venue address on its own line.',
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

  // Upload a feedback CSV: each row becomes a comment, grouped by campaign, round and draft.
  await page.getByRole('button', { name: 'Materials' }).click();
  const dialog = page.getByRole('dialog', { name: 'Materials' });
  await dialog.getByRole('heading', { name: 'Feedback to revision brief.' }).waitFor();
  const nextStep = dialog.getByRole('region', { name: 'Next step' });
  await nextStep.getByText('Start by adding feedback').waitFor();
  await dialog.locator('input[type=file]').setInputFiles({ name: 'spring-review.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await dialog.getByText('Saved spring-review.csv.').waitFor();
  await nextStep.getByText('Find the step your team repeats').waitFor();
  const section = name => dialog.locator('details > summary').filter({ hasText: name });
  await section(/^Feedback/).click();
  const feedback = dialog.getByRole('region', { name: 'Feedback comments' });
  await feedback.getByText('Spring summit · round 1 · invite v1').waitFor();
  assert.equal(await feedback.getByRole('checkbox').count(), 3);

  // A file with another extension is refused with the accepted list.
  await dialog.locator('input[type=file]').setInputFiles({ name: 'deck.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') });
  assert.match(await dialog.getByRole('alert').innerText(), /Only \.txt, \.md, \.csv files are accepted/);

  // Flag the two contradicting comments, then resolve the conflict as a person.
  await feedback.getByRole('checkbox', { name: 'Select comment by Maya' }).first().check();
  await feedback.getByRole('checkbox', { name: 'Select comment by Leo' }).check();
  await feedback.getByLabel('Conflict summary or decision question').fill('Shorten the intro or keep the long story?');
  await feedback.getByRole('button', { name: 'Flag conflict' }).click();
  await section('Conflicts and decisions').click();
  const conflicts = dialog.getByRole('region', { name: 'Conflicts' });
  await conflicts.getByText('Shorten the intro or keep the long story?').waitFor();
  assert.match(await section('Conflicts and decisions').innerText(), /1 open/);
  assert.match(await conflicts.innerText(), /Leo: “Keep the long intro; sponsors liked the story\.”/);
  await page.screenshot({ path: 'test-results/materials-conflict.png' });

  await conflicts.getByLabel('Resolution').fill('Shorten it and keep one line of the story.');
  await conflicts.getByRole('button', { name: 'Resolve conflict' }).click();
  await conflicts.getByText('Resolved by a person: Shorten it and keep one line of the story.').waitFor();
  assert.match(await section('Conflicts and decisions').innerText(), /0 open/);
  assert.match(await conflicts.innerText(), /Maya: “Shorten the intro, it buries the date\.”/, 'the original comments stay visible');

  assert.deepEqual(runtimeErrors, []);
  process.stdout.write('Materials browser check passed: CSV upload became comments, wrong file type refused, conflict flagged and resolved by a person.\n');
} finally {
  await browser.close();
}
