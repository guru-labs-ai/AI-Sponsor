/* Offline tests: one free month per email or phone number (29 Dec 2026).
   Run: node test-free-trial-once.js */
const assert = require('assert'); const fs = require('fs'); const path = require('path');
const { pastPlan } = require('./freetrial');
const over = { live: false, plan: 'monthly', accessUntil: 100 }; const on = { live: true, plan: 'monthly' };
const rows = [
  { user_id: 'reg-n', email: 'Nicole@x.com', phone: '+1 817 555 0100', access: 'Unpaid', stripe_subscription_id: 's_over' },
  { user_id: 'wa-n', email: 'nicole@x.com', phone: '+18175550100', access: 'Unpaid' },
  { user_id: 'reg-t', email: 'tara@x.com', phone: '+13105550100', access: 'Paid', stripe_subscription_id: 's_on' },
  { user_id: 'reg-w', email: 'wendy@x.com', phone: '+14845550100', access: 'Beta', stripe_subscription_id: 's_over' },
  { user_id: 'wa-new', email: '', phone: '+19995550100', access: 'Unpaid' },
];
const d = (p) => String(p || '').replace(/\D/g, '');
const db = { enabled: true, findByEmailOrPhone: async (m, p) => rows.filter((r) => (m && r.email.toLowerCase() === m) || (p && d(r.phone) === p)) };
const stripe = { getEndedPlan: async (id) => ({ s_over: over, s_on: on }[id]), findEndedPlans: async (m) => ({ live: m === 'tara@x.com', ended: m === 'deleted@x.com' ? [over] : [] }) };
const ask = (email, phone, s = stripe, b = db) => pastPlan({ email, phone }, { db: b, stripe: s });
const tests = [];
const test = (n, f) => tests.push([n, f]);
test('somebody new: free month as always', async () => assert.strictEqual(await ask('new@x.com', '+12025550100'), null));
test('same email, any capitals: no second one, same account kept', async () => {
  const r = await ask(' NICOLE@x.com', '+12025550100'); assert.ok(r.ended); assert.strictEqual(r.userId, 'reg-n');
});
test('same phone, new email, any spacing: no second one, and not merged into the old account', async () => {
  const r = await ask('other@x.com', '+1 (817) 555-0100'); assert.ok(r.ended); assert.strictEqual(r.userId, null);
});
test('deleted account: Stripe still knows the email', async () => assert.ok((await ask('deleted@x.com', '')).ended));
test('plan running: said so, on the email or only on the phone', async () => {
  assert.deepStrictEqual([(await ask('tara@x.com', '')).live, (await ask('tara@x.com', '')).sameEmail], [true, true]);
  const r = await ask('other@x.com', '+13105550100'); assert.deepStrictEqual([r.live, r.sameEmail, r.ended], [true, false, null]);
});
test('paid again after canceling: the running plan wins over the old one', async () => {
  const s = { ...stripe, findEndedPlans: async () => ({ live: true, ended: [over] }) };
  assert.strictEqual((await ask('nicole@x.com', '', s)).ended, null);
});
test('beta member, and a WhatsApp-only arrival: untouched', async () => {
  assert.strictEqual(await ask('wendy@x.com', ''), null); assert.strictEqual(await ask('new@x.com', '+19995550100'), null);
});
test('Stripe or the database down: nobody is turned away', async () => {
  const no = async () => { throw new Error('down'); };
  assert.strictEqual(await ask('nicole@x.com', '', { getEndedPlan: no, findEndedPlans: no }), null);
  assert.strictEqual(await ask('nicole@x.com', '', stripe, { enabled: true, findByEmailOrPhone: no }), null);
});
test('checkout, registration and codes all ask, before anything is written', () => {
  const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
  const part = (a, b) => { const i = src.indexOf(a); const j = src.indexOf(b, i); assert.ok(i > 0 && j > i, a); return src.slice(i, j); };
  assert.ok(part("app.post('/api/stripe/create-checkout'", 'createCheckoutSession({').includes('freetrial.pastPlan('));
  assert.ok(part("app.post('/register'", 'ghl.registerContact(').includes('freetrial.pastPlan('));
  assert.ok(part("app.post('/api/redeem-code'", 'db.redeemBetaCode(').includes('freetrial.pastPlan('));
});
(async () => {
  let pass = 0, fail = 0;
  for (const [n, f] of tests) { try { await f(); pass++; console.log(`  ok  ${n}`); } catch (e) { fail++; console.log(`  FAIL ${n}\n       ${e.message}`); } }
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
