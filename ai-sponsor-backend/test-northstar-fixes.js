/* Offline tests: three North Star mistakes Mariam asked to fix on 23 Dec 2026.
   1. "here over a day" said 84 next to 83 people: sign-ups by day counted a
      person with rows written on two days on both days.
   2. A note at the bottom said nobody had cancelled, after 11 had.
   3. "Paying" said 9 when Stripe had 5: a cancel only changed the row Stripe
      pointed at, and the WhatsApp copy of the person kept saying Paid.
   The SQL was dry-run read-only against the live database the same day
   (sign-ups by day 84 -> 83; the cancel fix touches exactly the 4 stale rows).

   Run: node test-northstar-fixes.js */
const assert = require('assert');
const fs = require('fs');

const db = fs.readFileSync(require.resolve('./db.js'), 'utf8');
const server = fs.readFileSync(require.resolve('./server.js'), 'utf8');
const between = (s, a, b) => { const i = s.indexOf(a); assert.ok(i >= 0, `missing ${a}`); return s.slice(i, s.indexOf(b, i + a.length)); };

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('sign-ups by day: each person once, on the day they first arrived', () => {
  const metrics = between(db, 'async function getMetrics()', 'const signupsByDay = {}');
  assert.ok(/SELECT first_signup::date AS day, COUNT\(\*\)::int AS n/.test(metrics));
  assert.ok(/MIN\(signup_date\) AS first_signup/.test(metrics));
  assert.ok(!/SELECT signup_date::date AS day/.test(metrics), 'the per-row count is gone');
});

test('the outdated "nobody has cancelled" note is gone, and the new one comes from Stripe', () => {
  const notes = between(server, 'dataNotes: dbFirst', '];');
  assert.ok(!notes.includes('No cancel events exist'));
  assert.ok(notes.includes('canceled.length'));
  assert.ok(notes.includes('still count in the people total'));
});

test('a cancel also changes the person\'s other Paid rows, never a Beta row, never their own twice', () => {
  const fn = between(db, 'async function setPersonAccessFromPaid', '\n}\n');
  assert.ok(fn.includes("WHERE access = 'Paid'"));
  assert.ok(fn.includes('user_id <> $1'));
  assert.ok(fn.includes('${PERSON_KEY} = (SELECT ${PERSON_KEY} FROM users WHERE user_id = $1)'));
  assert.ok(/setPersonAccessFromPaid,/.test(between(db, 'module.exports', '};')));
});

test('the cancel handler only does it when no other plan of theirs is live', () => {
  const handler = between(server, "case 'subscription_cancelled': {", "case 'trial_ending_soon'");
  const lookup = handler.indexOf('findLiveSubscriptions(user.email, { excludeId: result.subscriptionId })');
  const guard = handler.indexOf('if (Array.isArray(stillPaying) && !stillPaying.length)');
  const move = handler.indexOf('db.setPersonAccessFromPaid(user.user_id');
  assert.ok(lookup > 0 && guard > lookup && move > guard, 'lookup, then guard, then move');
  assert.ok(handler.indexOf("db.setAccess(user.user_id, isBeta ? 'Beta' : 'Unpaid')") < move, 'their own row still changes first, as before');
});

let pass = 0;
let fail = 0;
for (const [name, fn] of tests) {
  try { fn(); pass++; console.log(`  ok  ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
