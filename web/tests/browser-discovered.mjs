// Browser check for discovered events (M2.6): events Web Scout found appear in
// the plan list with their sources, and on the map only at city level. Runs
// against the same server and workspace database as browser-projects.mjs:
//
//   export EVENT_GTM_WORKSPACE_PATH=/tmp/growthx-browser.sqlite AGENT_MODEL_PROVIDER=stub EVENT_GTM_DEMO_ENABLED=true
//   pnpm build && pnpm start          # terminal 1
//   pnpm test:browser                 # terminal 2
//
// Discovered events are seeded straight into the workspace database, as if
// Web Scout had recorded them. Screenshots land in test-results/.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';

const origin = process.env.EVENT_GTM_BASE_URL || 'http://localhost:3010';
const databasePath = process.env.EVENT_GTM_WORKSPACE_PATH;
assert.ok(databasePath, 'Set EVENT_GTM_WORKSPACE_PATH to the database the server uses.');
await mkdir('test-results', { recursive: true });

function seed(workspaceId) {
  // The server and worker hold the same file; wait for their writes instead of failing.
  const db = new DatabaseSync(databasePath, { timeout: 10_000 });
  const now = new Date().toISOString();
  const events = [
    { title: 'Data Infra Day SF', city: 'San Francisco', venue: 'Pier 27', url: 'https://datainfra.dev/2027', starts: '2027-02-03', conflicting: false },
    { title: 'Agents Online Summit', city: 'Online', venue: null, url: 'https://agents-online.dev/', starts: '2027-01-20', conflicting: false },
    { title: 'Platform Week Lisbon', city: 'Lisbon', venue: 'FIL', url: 'https://platformweek.dev/', starts: '2027-03-10', conflicting: true },
  ];
  for (const event of events) {
    const id = `disc_${randomUUID()}`;
    db.prepare(`INSERT INTO discovered_events(id, workspace_id, catalog_edition_id, title, starts_on, ends_on, city, country, venue, organizer, url, status, first_seen_at, last_verified_at, created_at, updated_at)
      VALUES(?, ?, NULL, ?, ?, NULL, ?, NULL, ?, NULL, ?, 'candidate', ?, ?, ?, ?)`).run(id, workspaceId, event.title, event.starts, event.city, event.venue, event.url, now, now, now, now);
    const claim = (field, value, status, source) => db.prepare(`INSERT INTO claims(id, workspace_id, subject_type, subject_id, field, value, status, source_url, observed_at, created_at) VALUES(?, ?, 'discovered_event', ?, ?, ?, ?, ?, ?, ?)`)
      .run(`claim_${randomUUID()}`, workspaceId, id, field, value, status, source, now, now);
    claim('title', event.title, 'pending', event.url);
    claim('startsOn', event.starts, event.conflicting ? 'conflicting' : 'pending', event.url);
    if (event.conflicting) claim('startsOn', '2027-03-17', 'conflicting', 'https://news.platformweek.dev/moved');
  }
  db.close();
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const runtimeErrors = [];
try {
  for (const viewport of [{ name: 'desktop', width: 1440, height: 900 }, { name: 'mobile', width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    page.on('pageerror', error => runtimeErrors.push(error.message));
    await page.goto(`${origin}/classic`);
    await page.getByLabel('Your company website').fill('example.com');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Who’s in the room?').fill('Platform engineering leads');
    await page.getByRole('button', { name: /Create my event plan|Opening your plan/ }).click();
    await page.getByRole('heading', { name: 'Your event plan.' }).waitFor();
    // The plan view renders before the guest session and brief are saved; wait for them.
    let workspace = {};
    for (let attempt = 0; attempt < 60 && !(workspace.workspaceId && workspace.briefVersion > 0); attempt++) {
      if (attempt) await page.waitForTimeout(500);
      workspace = await page.evaluate(async () => (await fetch('/api/workspace', { cache: 'no-store' })).json());
    }
    assert.ok(workspace.workspaceId, `the workspace snapshot loads: ${JSON.stringify(workspace).slice(0, 200)}`);
    seed(workspace.workspaceId);
    const listed = await page.evaluate(async () => (await fetch('/api/discovered-events', { cache: 'no-store' })).json());
    assert.equal(listed.events.length, 3, 'the API lists the seeded events');
    await page.reload();
    await page.getByRole('heading', { name: 'Your event plan.' }).waitFor();

    const section = page.getByRole('region', { name: 'Found on the web' });
    await section.waitFor({ timeout: 20_000 });
    assert.equal(await section.locator('.tg-discovered-card').count(), 3);
    const text = await section.innerText();
    assert.match(text, /not yet verified/);
    assert.match(text, /City-level location \(San Francisco\) · approximate, not the venue/);
    assert.match(text, /Online · list only, not on the map/);
    assert.match(text, /Lisbon · not on the map/);
    assert.match(text, /Sources disagree \(startsOn\)/);
    assert.match(text, /datainfra\.dev/, 'each card names its source');

    if (viewport.name === 'desktop') {
      // Only the San Francisco event gets a pin, and it is marked approximate.
      const pins = page.locator('.tg-photo-pin[data-source="web"]');
      await pins.first().waitFor({ timeout: 20_000 });
      assert.equal(await pins.count(), 1);
      assert.match(await pins.first().getAttribute('aria-label'), /Data Infra Day SF\. City-level location/);
    }
    const overflow = await page.evaluate(() => {
      const width = document.documentElement.clientWidth;
      const wide = [...document.querySelectorAll('body *')].filter(element => element.getBoundingClientRect().right > width + 1 && element.getBoundingClientRect().width > 0)
        .slice(0, 5).map(element => `${element.tagName.toLowerCase()}.${String(element.className).split(' ')[0]}`);
      return { extra: document.documentElement.scrollWidth - width, wide };
    });
    assert.ok(overflow.extra <= 1, `no horizontal scroll on ${viewport.name}: ${overflow.wide.join(', ')}`);
    await section.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `test-results/discovered-${viewport.name}.png` });
    await context.close();
  }
  assert.deepEqual(runtimeErrors, []);
  process.stdout.write('Discovered events browser check passed.\n');
} finally {
  await browser.close();
}
