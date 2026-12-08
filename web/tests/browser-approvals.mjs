// Browser check for approvals (M3.6): a pending email shows its exact content,
// recipient and sending account; editing it creates a new request, and
// approving that runs the edited content, not the original. Runs against the
// same server and database as the other browser checks, with the fake email
// provider so nothing is delivered:
//
//   export EVENT_GTM_WORKSPACE_PATH=/tmp/growthx-browser.sqlite AGENT_MODEL_PROVIDER=stub EVENT_GTM_DEMO_ENABLED=true EMAIL_PROVIDER=fake
//   pnpm build && pnpm start          # terminal 1
//   pnpm test:browser                 # terminal 2
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';

const origin = process.env.EVENT_GTM_BASE_URL || 'http://localhost:3010';
const databasePath = process.env.EVENT_GTM_WORKSPACE_PATH;
assert.ok(databasePath, 'Set EVENT_GTM_WORKSPACE_PATH to the database the server uses.');
await mkdir('test-results', { recursive: true });

const ORIGINAL = 'Hi — could you share the 2027 sponsorship prospectus and available tiers?';
const EDITED = 'Hi Dana — could you send the 2027 prospectus? We are most interested in the workshop track.';
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);

const open = () => new DatabaseSync(databasePath, { timeout: 10_000 });

/** A contact, a thread, a draft and its pending approval, as Partnerships would create them. */
function seed(workspaceId) {
  const db = open();
  const now = new Date().toISOString();
  const ids = { contact: `contact_${randomUUID()}`, channel: `channel_${randomUUID()}`, thread: `thread_${randomUUID()}`, message: `message_${randomUUID()}`, approval: `approval_${randomUUID()}` };
  const to = `sponsors-${randomUUID().slice(0, 6)}@aiinfra-browser.dev`;
  const subject = 'Sponsoring AI Infra Summit 2027';
  db.prepare(`INSERT INTO contacts(id, workspace_id, organization, kind, source_url, consent_basis, created_at, updated_at) VALUES(?, ?, 'AI Infra Summit', 'role_inbox', 'https://aiinfra-browser.dev/sponsor', 'published_for_contact', ?, ?)`).run(ids.contact, workspaceId, now, now);
  db.prepare(`INSERT INTO contact_channels(id, workspace_id, contact_id, channel, address, verified, source_url, created_at) VALUES(?, ?, ?, 'email', ?, 0, 'https://aiinfra-browser.dev/sponsor', ?)`).run(ids.channel, workspaceId, ids.contact, to, now);
  db.prepare(`INSERT INTO outreach_threads(id, workspace_id, contact_id, channel_id, subject, status, created_at, updated_at) VALUES(?, ?, ?, ?, ?, 'open', ?, ?)`).run(ids.thread, workspaceId, ids.contact, ids.channel, subject, now, now);
  db.prepare(`INSERT INTO messages(id, workspace_id, thread_id, direction, status, to_address, subject, body, simulated, created_at, updated_at) VALUES(?, ?, ?, 'outbound', 'draft', ?, ?, ?, 0, ?, ?)`).run(ids.message, workspaceId, ids.thread, to, subject, ORIGINAL, now, now);
  const payload = { messageId: ids.message, to, subject, body: ORIGINAL };
  const json = canonical(payload);
  db.prepare(`INSERT INTO approval_requests(id, workspace_id, kind, payload_json, payload_hash, summary, recipient, channel, account, status, requested_by, expires_at, created_at, updated_at)
    VALUES(?, ?, 'send_email', ?, ?, ?, ?, 'email', 'outreach@demo.growthx.invalid', 'pending', 'partnerships', ?, ?, ?)`)
    .run(ids.approval, workspaceId, json, createHash('sha256').update(json).digest('hex'), `Email to ${to}`, to, new Date(Date.now() + 86_400_000).toISOString(), now, now);
  db.close();
  return { ...ids, to };
}

async function openPlan(page) {
  await page.goto(`${origin}/classic`);
  await page.getByLabel('Your company website').fill('example.com');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Who’s in the room?').fill('Platform engineering leads');
  await page.getByRole('button', { name: /Create my event plan|Opening your plan/ }).click();
  await page.getByRole('heading', { name: 'Your event plan.' }).waitFor();
  let workspace = {};
  for (let attempt = 0; attempt < 60 && !(workspace.workspaceId && workspace.briefVersion > 0); attempt++) {
    if (attempt) await page.waitForTimeout(500);
    workspace = await page.evaluate(async () => (await fetch('/api/workspace', { cache: 'no-store' })).json());
  }
  assert.ok(workspace.workspaceId, 'the workspace loads');
  return workspace.workspaceId;
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const runtimeErrors = [];
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', error => runtimeErrors.push(error.message));
  const workspaceId = await openPlan(page);
  const seeded = seed(workspaceId);

  const button = page.getByRole('button', { name: /^Approvals, \d+ waiting/ });
  await page.waitForFunction(() => /Approvals, 1 waiting/.test(document.querySelector('.tg-approvals-button')?.getAttribute('aria-label') ?? ''), null, { timeout: 25_000 });
  await button.click();
  const dialog = page.getByRole('dialog', { name: 'Approvals' });
  const card = dialog.getByRole('article', { name: `Email to ${seeded.to}` });
  await card.waitFor();
  assert.match(await dialog.getByRole('note').innerText(), /Course mode: approved actions are simulated/, 'the inbox says nothing is really sent');
  const shown = await card.innerText();
  assert.match(shown, new RegExp(seeded.to.replace(/[.]/g, '\\.')));
  assert.match(shown, /outreach@demo\.growthx\.invalid/, 'the sending account is shown');
  assert.match(shown, /No cost/);
  assert.ok(shown.includes(ORIGINAL), 'the exact content is shown');
  await page.screenshot({ path: 'test-results/approvals-pending.png' });

  // Edit: a new pending request replaces the original.
  await card.getByRole('button', { name: 'Edit' }).click();
  await card.getByLabel('Email').fill(EDITED);
  await card.getByRole('button', { name: 'Save edit' }).click();
  await page.waitForFunction(text => [...document.querySelectorAll('.tg-approval-body')].some(item => item.textContent === text), EDITED, { timeout: 15_000 });
  const edited = dialog.getByRole('article', { name: `Email to ${seeded.to}` });
  assert.equal(await edited.count(), 1, 'only the edited request is waiting');
  assert.ok((await edited.innerText()).includes(EDITED));

  await edited.getByRole('button', { name: 'Approve' }).click();
  await dialog.getByText(/nothing was delivered/).first().waitFor({ timeout: 15_000 });
  await page.screenshot({ path: 'test-results/approvals-approved.png' });

  // The database shows what actually ran.
  const db = open();
  const original = db.prepare('SELECT status FROM approval_requests WHERE id = ?').get(seeded.approval);
  assert.equal(original.status, 'superseded');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM executions WHERE approval_id = ?').get(seeded.approval).n, 0, 'the original never ran');
  const revised = db.prepare('SELECT * FROM approval_requests WHERE supersedes_id = ?').get(seeded.approval);
  assert.equal(revised.status, 'executed');
  const execution = db.prepare('SELECT * FROM executions WHERE approval_id = ?').get(revised.id);
  assert.equal(execution.simulated, 1);
  const result = JSON.parse(execution.result_json);
  assert.ok(result.sentBody.startsWith(EDITED), 'the edited content is what ran');
  assert.ok(!result.sentBody.includes(ORIGINAL));
  const message = db.prepare('SELECT status, body FROM messages WHERE id = ?').get(seeded.message);
  assert.deepEqual({ ...message }, { status: 'sent', body: EDITED });
  db.close();
  await context.close();

  // Mobile: the inbox fits without sideways scrolling.
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const phone = await mobile.newPage();
  phone.on('pageerror', error => runtimeErrors.push(error.message));
  const mobileWorkspace = await openPlan(phone);
  seed(mobileWorkspace);
  await phone.waitForFunction(() => /Approvals, 1 waiting/.test(document.querySelector('.tg-approvals-button')?.getAttribute('aria-label') ?? ''), null, { timeout: 25_000 });
  await phone.getByRole('button', { name: /^Approvals, 1 waiting/ }).click();
  await phone.getByRole('dialog', { name: 'Approvals' }).getByRole('article').waitFor();
  const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, 'no horizontal scroll on mobile');
  await phone.screenshot({ path: 'test-results/approvals-mobile.png' });
  await mobile.close();

  assert.deepEqual(runtimeErrors, []);
  process.stdout.write('Approvals browser check passed: exact content shown, edit replaced the request, the edited email is what ran, and course mode is shown.\n');
} finally {
  await browser.close();
}
