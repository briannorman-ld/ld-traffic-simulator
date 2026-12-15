#!/usr/bin/env node
/**
 * Sends real-user traffic to the hosted app, for demos of guarded rollouts and flag monitoring.
 *
 * Each "user" is a fresh headless browser with empty storage, so the app's own LaunchDarkly client
 * gets a new anonymous context and counts as a distinct user (the unit a guarded rollout measures).
 * Each one opens the app, runs one short simulation so the end-of-run summary card renders, then
 * stays open long enough for the observability plugin's 30 s export to send its errors and spans.
 *
 * The simulation inside each browser targets SIM_CLIENT_SIDE_ID (by default the traffic-simulator
 * project's Test environment), so its simulated visitors stay out of the environment being demoed.
 *
 *   node scripts/traffic.mjs --users 40 --concurrency 5
 *   node scripts/traffic.mjs --url http://localhost:5173/ --users 3
 */
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values: opt } = parseArgs({
  options: {
    url: { type: 'string', default: 'https://briannorman-ld.github.io/ld-traffic-simulator/' },
    users: { type: 'string', default: '20' },
    concurrency: { type: 'string', default: '5' },
    'client-side-id': { type: 'string', default: process.env.SIM_CLIENT_SIDE_ID ?? '6b218415ff09040732657827' },
    flag: { type: 'string', default: 'sim-o11y-test' },
    event: { type: 'string', default: 'phase2-test-event' },
    visitors: { type: 'string', default: '5' },
    'linger-seconds': { type: 'string', default: '35' },
    headed: { type: 'boolean', default: false },
  },
});

const users = Number(opt.users);
const concurrency = Math.max(1, Math.min(Number(opt.concurrency), users));
const lingerMs = Number(opt['linger-seconds']) * 1000;

/** The saved draft the app reads from localStorage on load (see src/storage.ts). */
const draft = {
  api: { token: null, projectKey: '', environmentKey: '' },
  clientSideId: opt['client-side-id'],
  flags: [
    {
      id: 'pw-flag',
      key: opt.flag,
      eventKeys: [opt.event],
      variations: [
        { id: 'pw-v0', index: 0, label: 'Control', rates: { [opt.event]: 30 } },
        { id: 'pw-v1', index: 1, label: 'Treatment', rates: { [opt.event]: 60 } },
      ],
    },
  ],
  contextKinds: [{ id: 'pw-kind', kind: 'user', keyPrefix: 'pw-user-', anonymous: false, attributes: [] }],
  intervalMs: 200,
  maxContexts: Number(opt.visitors),
};

const browser = await chromium.launch({ headless: !opt.headed });
const tally = { card: 0, fallback: 0, none: 0, failed: 0 };

async function visit(n) {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await context.addInitScript((d) => localStorage.setItem('lts:draft', JSON.stringify(d)), draft);
    // Observability loads in its own chunk after the page. A run started before it's ready isn't
    // reported, so wait for the plugin's first request to its backend.
    const observabilityReady = page
      .waitForResponse((r) => r.url().includes('observability.app.launchdarkly.com'), { timeout: 30_000 })
      .catch(() => console.log(`user ${n}: observability never loaded; this run won't be reported`));
    await page.goto(opt.url, { waitUntil: 'load' });
    await observabilityReady;
    const start = page.getByRole('button', { name: 'Start', exact: true });
    await start.click({ timeout: 20_000 });
    // The run ends when the Start button comes back (it reads "Starting…", then Stop, meanwhile).
    await start.waitFor({ state: 'detached', timeout: 5_000 }).catch(() => {});
    await start.waitFor({ timeout: 120_000 });
    const summary = page.locator('.run-summary');
    const shown = await summary.waitFor({ timeout: 5_000 }).then(() => true, () => false);
    const text = shown ? await summary.innerText() : '';
    const result = !shown ? 'none' : text.includes("couldn't be shown") ? 'fallback' : 'card';
    tally[result]++;
    console.log(`user ${n}: run finished, summary card: ${result}`);
    await page.waitForTimeout(lingerMs);
  } catch (error) {
    tally.failed++;
    console.log(`user ${n}: failed: ${error.message.split('\n')[0]}`);
  } finally {
    await context.close();
  }
}

console.log(`${users} users against ${opt.url}, ${concurrency} at a time`);
let next = 1;
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (next <= users) await visit(next++);
  }),
);
await browser.close();
console.log(
  `done: ${tally.card} card, ${tally.fallback} fallback (buggy), ${tally.none} no card (off), ${tally.failed} failed`,
);
