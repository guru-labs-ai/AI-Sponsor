/* Offline tests: "Access running out" on its own repeats once a week, not
   twice a day (Mariam, 23 Dec 2026: "make those ai sponsor updates about 30
   day trial ending less frequent, its too frequent now"). Anything else wrong
   keeps the twice-a-day repeat.

   Run: node test-slow-alert.js */
const assert = require('assert');

process.env.SLACK_BOT_TOKEN = 'xoxb-test-token';
delete process.env.SLACK_CUSTOMER_CHANNEL;
delete process.env.DATABASE_URL;

const posts = [];
global.fetch = async (url, opts) => {
  if (String(url).includes('slack.com')) {
    posts.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ ok: true, ts: '1795110000.000100', channel: 'C0CANT8BT17' }) };
  }
  throw new Error(`unexpected fetch ${url}`);
};

const db = require('./db');
let events = [];
let clock = 0;
db.enabled = true;
db.getEvents = async (u, n) => events.filter((e) => e.user === u).slice(0, n);
db.recordEvent = async (u, event, detail) => { events.unshift({ user: u, event, detail, created_at: new Date(clock).toISOString() }); };

const status = require('./status');
Date.now = () => clock;
const at = (iso) => { clock = Date.parse(iso); return iso; };
const ACCESS = { name: 'Access running out', group: 'Money', state: 'warn', detail: 'free access ends within 30 days for 3 people on a 60-day group code' };
const OTHER = { name: 'Meetings list', group: 'Sponsor', state: 'warn', detail: 'UA list is 9 days old' };
const amber = (iso, ...bad) => ({ checkedAt: at(iso), overall: 'warn', checks: [...bad, { name: 'Database', group: 'Backend', state: 'ok', detail: 'answering' }] });
const run = (data) => status._internals.checkAndAlert(data);

let passed = 0;
let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}

(async () => {
  await t('the repeat window: a week for access alone, 12 hours otherwise', async () => {
    const r = status._internals.repeatAfter;
    assert.strictEqual(r('Access running out:warn'), 7 * 24 * 3600 * 1000);
    assert.strictEqual(r('Access running out:warn|Meetings list:warn'), 12 * 3600 * 1000);
    assert.strictEqual(r('WhatsApp number:down'), 12 * 3600 * 1000);
    assert.strictEqual(r(''), 12 * 3600 * 1000);
  });

  await t('access alone: posts once (after the usual one-run wait for an amber)', async () => {
    assert.strictEqual((await run(amber('2026-12-23T05:30:00Z', ACCESS))).posted, false);
    assert.strictEqual((await run(amber('2026-12-23T05:45:00Z', ACCESS))).posted, true);
    assert.strictEqual(posts.length, 1);
  });

  await t('access alone: not again 12 hours later, nor 6 days later', async () => {
    assert.strictEqual((await run(amber('2026-12-23T18:00:00Z', ACCESS))).posted, false);
    assert.strictEqual((await run(amber('2026-12-29T05:45:00Z', ACCESS))).posted, false);
    assert.strictEqual(posts.length, 1);
  });

  await t('access alone: posted again a week later', async () => {
    assert.strictEqual((await run(amber('2026-12-30T06:00:00Z', ACCESS))).posted, true);
    assert.strictEqual(posts.length, 2);
  });

  await t('access plus something else: still repeats after 12 hours', async () => {
    events = [];
    posts.length = 0;
    await run(amber('2027-01-02T06:00:00Z', ACCESS, OTHER));
    assert.strictEqual((await run(amber('2027-01-02T06:15:00Z', ACCESS, OTHER))).posted, true);
    assert.strictEqual((await run(amber('2027-01-02T12:00:00Z', ACCESS, OTHER))).posted, false);
    assert.strictEqual((await run(amber('2027-01-02T18:30:00Z', ACCESS, OTHER))).posted, true);
    assert.strictEqual(posts.length, 2);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
