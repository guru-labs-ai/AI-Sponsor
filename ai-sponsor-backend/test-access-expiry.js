/* Offline tests: the "Access running out" check says whether the people whose
   free access ends are real beta members or group-code people from the
   meetings outreach (AAFOUNDER, NAFOUNDER). Both are stored as 'Beta'; on
   19 Dec 2026 the alert about the first AAFOUNDER date read like a beta
   member's, and Mariam asked for the two to be told apart.

   No database: db.accessExpiringSoon is replaced by hand.
   Run: node test-access-expiry.js */
const assert = require('assert');

delete process.env.DATABASE_URL;
global.fetch = async (url) => { throw new Error(`unexpected fetch ${url}`); };

const db = require('./db');
const { _internals: { checkAccessExpiry } } = require('./status');

db.enabled = true;
const answer = (codes, beta) => {
  db.accessExpiringSoon = async () => ({ soon: codes.n + beta.n, beta, codes });
};
const none = { n: 0, firstAt: null, codeDays: null };

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('only group-code people: named as such, not as beta', async () => {
  answer({ n: 1, firstAt: '2027-01-18T16:44:00Z', codeDays: 60 }, none);
  const r = await checkAccessExpiry();
  assert.strictEqual(r.state, 'warn');
  assert.strictEqual(r.detail, 'free access ends within 30 days for 1 person on a 60-day group code from the meetings outreach (not beta), first on 2027-01-18');
});

test('only real beta members', async () => {
  answer(none, { n: 2, firstAt: '2027-01-31T10:00:00Z', codeDays: null });
  const r = await checkAccessExpiry();
  assert.strictEqual(r.detail, 'free access ends within 30 days for 2 real beta members, first on 2027-01-31');
});

test('both kinds: each counted and dated on its own', async () => {
  answer({ n: 3, firstAt: '2027-01-18T16:44:00Z', codeDays: 60 }, { n: 1, firstAt: '2027-01-31T10:00:00Z', codeDays: null });
  const r = await checkAccessExpiry();
  assert.strictEqual(r.detail, 'free access ends within 30 days for 3 people on a 60-day group code from the meetings outreach (not beta), first on 2027-01-18 · 1 real beta member, first on 2027-01-31');
});

test('nobody: still OK', async () => {
  answer(none, none);
  const r = await checkAccessExpiry();
  assert.strictEqual(r.state, 'ok');
});

(async () => {
  let pass = 0;
  let fail = 0;
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log(`  ok  ${name}`); }
    catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
