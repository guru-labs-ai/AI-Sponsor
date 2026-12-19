/* Offline tests: a sign-up whose program is not one the sponsor has notes for
   says "Other" on the Slack alert and tags Mariam, so the notes can be added
   before they talk much (Mariam, 19 Dec 2026, after a Cocaine Anonymous
   member signed up with no CA notes: "just say other on alert"). The program
   itself is never named in Slack.

   Run: node test-other-program.js */
const assert = require('assert');
const fs = require('fs');

process.env.SLACK_BOT_TOKEN = 'xoxb-test-token';
process.env.SLACK_ALERTS_CHANNEL = 'C_TEST';

const alerts = require('./alerts');

let sent = [];
global.fetch = async (url, opts) => {
  sent.push({ url, body: JSON.parse(opts.body) });
  return { ok: true, json: async () => ({ ok: true }) };
};

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('card codes and programs with notes are not "Other"', () => {
  for (const f of ['DA, BDA, UA, ACA', 'AA, NA, Al-Anon', 'OA, GA, SLAA, WA', 'Unsure', '', null,
    'Cocaine Anonymous', 'cocaine anonymous', 'CA', 'Alcoholics Anonymous', 'Adult Children of Alcoholics & Dysfunctional Families']) {
    assert.strictEqual(alerts.hasOtherProgram(f), false, String(f));
  }
});

test('anything else typed in is "Other", alone or next to cards', () => {
  for (const f of ['Emotions Anonymous', 'DA, Marijuana Anonymous', 'CoDA', 'Crystal Meth Anonymous', 'SMART Recovery']) {
    assert.strictEqual(alerts.hasOtherProgram(f), true, f);
  }
});

test('every program with its own notes in the master prompt counts as known', () => {
  const src = fs.readFileSync(require.resolve('./server.js'), 'utf8');
  const start = src.indexOf('### Program-Specific Knowledge');
  const end = src.indexOf('## HOW YOU COMMUNICATE');
  const codes = [...src.slice(start, end).matchAll(/^\*\*([A-Z][A-Za-z-]+) \(/gm)].map((m) => m[1]);
  assert.ok(codes.length >= 11, codes.join(','));
  for (const c of codes) assert.strictEqual(alerts.hasOtherProgram(c), false, `${c} has notes but would alert`);
});

test('an "Other" sign-up: says Other, tags Mariam, needs attention, never names the program', async () => {
  sent = [];
  await alerts.registered({ name: 'Jim D.', email: 'j@mail.test', access: 'Paid', sponsorName: 'Bill', otherProgram: true });
  const t = sent[0].body.text;
  assert.ok(t.startsWith('<@U0B8NJSJYQH> '), t);
  assert.ok(t.includes('*Program:* Other, one the sponsor has no notes for yet'), t);
  assert.ok(t.includes('Needs attention'), t);
  assert.ok(!/anonymous/i.test(t), t);
});

test('a normal sign-up: no tag, no program line, still Info', async () => {
  sent = [];
  await alerts.registered({ name: 'Ana', email: 'a@mail.test', access: 'Paid' });
  const t = sent[0].body.text;
  assert.ok(!t.includes('<@U0B8NJSJYQH>'), t);
  assert.ok(!t.includes('*Program:*'), t);
  assert.ok(t.includes('Info'), t);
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
