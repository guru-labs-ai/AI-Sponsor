/* Offline tests: "Access running out" never goes to Slack, alone or next to
   another problem (Mariam, 31 Dec 2026: "remove it. It's just the same
   messages all over again"). Everything else still alerts as before.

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
  await t('access alone: never posts', async () => {
    for (const iso of ['2026-12-23T05:30:00Z', '2026-12-23T05:45:00Z', '2026-12-31T05:45:00Z']) {
      assert.strictEqual((await run(amber(iso, ACCESS))).posted, false);
    }
    assert.strictEqual(posts.length, 0);
  });

  await t('another problem alongside: posts, without the access lines', async () => {
    await run(amber('2027-01-02T06:00:00Z', ACCESS, OTHER));
    assert.strictEqual((await run(amber('2027-01-02T06:15:00Z', ACCESS, OTHER))).posted, true);
    assert.strictEqual(posts.length, 1);
    assert.ok(JSON.stringify(posts[0]).includes('Meetings list'));
    assert.ok(!JSON.stringify(posts[0]).includes('Access running out'));
  });

  await t('the other problem keeps its 12 hour repeat', async () => {
    assert.strictEqual((await run(amber('2027-01-02T12:00:00Z', ACCESS, OTHER))).posted, false);
    assert.strictEqual((await run(amber('2027-01-02T18:30:00Z', ACCESS, OTHER))).posted, true);
    assert.strictEqual(posts.length, 2);
  });

  await t('other problem fixed, access still amber: the all-clear goes out', async () => {
    const r = await run(amber('2027-01-02T19:00:00Z', ACCESS));
    assert.deepStrictEqual(r.backToNormal, ['Meetings list']);
    assert.strictEqual(posts.length, 3);
    assert.ok(!JSON.stringify(posts[2]).includes('Access running out'));
  });

  await t('an alert filed before this change is still the same problem, no extra post', async () => {
    posts.length = 0;
    events = [{ user: 'system-status', event: 'status_alert', created_at: '2027-01-03T06:00:00Z', detail: { signature: 'Access running out:warn|Meetings list:warn', names: ['Meetings list', 'Access running out'], ts: '1.1' } }];
    await run(amber('2027-01-03T07:00:00Z', ACCESS, OTHER));
    assert.strictEqual((await run(amber('2027-01-03T07:15:00Z', ACCESS, OTHER))).posted, false);
    const r = await run(amber('2027-01-03T08:00:00Z', ACCESS));
    assert.deepStrictEqual(r.backToNormal, ['Meetings list']);
    assert.ok(!JSON.stringify(posts).includes('Access running out'));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
