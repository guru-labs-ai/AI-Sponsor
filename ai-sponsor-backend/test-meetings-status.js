/* Offline tests: the status check watches how old the meetings list is.

   23 Nov to 7 Dec 2026 the weekly "Meetings list refresh" failed three times,
   only GitHub knew, and from 7 Dec members got no meetings for any program.
   Mariam, 12 Dec: "I shouldn't need to remind you that it needs to be updated".
   Nothing here touches the network: the list is put in place by hand and the
   clock is passed in.

   Run: node test-meetings-status.js */
const assert = require('assert');

delete process.env.DATABASE_URL;
global.fetch = async (url) => { throw new Error(`unexpected fetch ${url}`); };

const meetings = require('./meetings');
const { _internals: { checkMeetings, timed } } = require('./status');

const DAY = 86400000;
const NOW = Date.parse('2026-12-12T13:00:00Z');
const ago = (days) => new Date(NOW - days * DAY).toISOString();
const list = (checked) => ({
  generatedAt: ago(1),
  checked,
  meetings: Object.keys(checked).map((p, i) => ({ id: `${p}-${i}`, program: p })),
});

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('every program updated by the last run is OK, and says when', () => {
  meetings._setData(list({ AA: ago(2), NA: ago(2), DA: ago(4.5) }));
  const r = checkMeetings(NOW);
  assert.strictEqual(r.state, 'ok');
  assert.strictEqual(r.detail, `all 3 programs up to date, last updated ${ago(2).slice(0, 10)}`);
});

test('one missed run (Monday and Thursday runs, so over 5 days) is already amber', () => {
  meetings._setData(list({ AA: ago(2), NA: ago(5.5) }));
  const r = checkMeetings(NOW);
  assert.strictEqual(r.state, 'warn');
  assert.ok(r.detail.startsWith('the last update missed NA'), r.detail);
});

test('a long-missed program is amber, named, and says when members would lose it', () => {
  meetings._setData(list({ AA: ago(2), OA: ago(10) }));
  const r = checkMeetings(NOW);
  assert.strictEqual(r.state, 'warn');
  assert.ok(r.detail.includes(`OA (updated ${ago(10).slice(0, 10)})`), r.detail);
  assert.ok(!r.detail.includes('AA'), 'a fresh program is not named');
  assert.ok(r.impact.startsWith('Nothing is lost yet'), r.impact);
  assert.ok(r.impact.includes(new Date(NOW + 11 * DAY).toISOString().slice(0, 10)), r.impact);
  assert.ok(r.action.includes('Meetings list refresh'), r.action);
});

test('Thursday to Monday with GitHub running hours late (4.9 days) is still OK', () => {
  meetings._setData(list({ AA: ago(4.9) }));
  assert.strictEqual(checkMeetings(NOW).state, 'ok');
});

test('the refresh runs twice a week, so one failed run is retried by itself', () => {
  const yml = require('fs').readFileSync(require('path').join(__dirname, '..', '.github', 'workflows', 'meetings-refresh.yml'), 'utf8');
  const crons = [...yml.matchAll(/cron:\s*'([^']+)'/g)].map((m) => m[1].split(/\s+/)[4]);
  assert.deepStrictEqual(crons.sort(), ['1', '4'], 'Monday and Thursday: ' + crons.join(','));
});

test('past 21 days is red, because members get no meetings at all', () => {
  meetings._setData(list({ AA: ago(26), NA: ago(26) }));
  const r = checkMeetings(NOW);
  assert.strictEqual(r.state, 'down');
  assert.ok(r.detail.startsWith('no meetings for any program'), r.detail);
  assert.ok(r.impact.includes('get none'), r.impact);
});

test('one stale program among fresh ones is red and named', () => {
  meetings._setData(list({ AA: ago(2), WA: ago(22) }));
  const r = checkMeetings(NOW);
  assert.strictEqual(r.state, 'down');
  assert.ok(r.detail.startsWith('no meetings for WA:'), r.detail);
});

test('the 12 Dec state (every program last updated 16 Nov) is red', () => {
  const at = '2026-11-16T13:49:50.882Z';
  meetings._setData(list({ AA: at, NA: at, DA: at, BDA: at, WA: at, 'Al-Anon': at, ACA: at, UA: at, OA: at, SLAA: at }));
  const r = checkMeetings(NOW);
  assert.strictEqual(r.state, 'down');
  assert.ok(r.detail.startsWith('no meetings for any program'), r.detail);
});

test('no list at all is red', () => {
  meetings._setData(null);
  // load() would read the real file; a broken file is what this stands for.
  const real = meetings.load;
  meetings.load = () => null;
  try {
    assert.strictEqual(checkMeetings(NOW).state, 'down');
  } finally {
    meetings.load = real;
  }
});

test('a list without per-program dates falls back to when it was built', () => {
  meetings._setData({ generatedAt: ago(30), meetings: [{ id: 'x', program: 'UA' }] });
  const r = checkMeetings(NOW);
  assert.strictEqual(r.state, 'down');
  assert.ok(r.detail.includes('UA'), r.detail);
});

test('it is on the status page, in the sponsor group', async () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'status.js'), 'utf8');
  assert.ok(src.includes("timed('Meetings list', 'The sponsor', async () => checkMeetings())"));
  meetings._setData(list({ AA: ago(1) }));
  const r = await timed('Meetings list', 'The sponsor', async () => checkMeetings());
  assert.strictEqual(r.state, 'ok');
  assert.strictEqual(r.group, 'The sponsor');
});

(async () => {
  let pass = 0;
  let fail = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      pass++;
      console.log(`  ok  ${name}`);
    } catch (e) {
      fail++;
      console.log(`  FAIL ${name}\n       ${e.message}`);
    }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
})();
