/* Offline tests: pausing the sponsor for somebody whose plan is over, letting
   a crisis through, and starting again at the price they chose (29 Dec 2026).
   No database, Stripe, Meta or model. Run: node test-pause-unpaid.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
for (const k of ['DATABASE_URL', 'STRIPE_SECRET_KEY', 'ANTHROPIC_API_KEY']) delete process.env[k];
process.env.STRIPE_PRICE_MONTHLY = 'price_m';
process.env.STRIPE_PRICE_ANNUAL = 'price_y';

function load(env) {
  for (const k of ['ACCESS_ENFORCEMENT', 'ACCESS_ENFORCEMENT_ONLY']) delete process.env[k];
  Object.assign(process.env, env);
  delete require.cache[require.resolve('./access')];
  return require('./access');
}
const LIST = { ACCESS_ENFORCEMENT: 'on', ACCESS_ENFORCEMENT_ONLY: 'wa-joe, wa-nicole' };
const stripe = require('./stripe');
const trial = require('./trialnotice');
const sec = (iso) => Date.parse(iso) / 1000;
const NOW = new Date('2026-12-29T12:00:00Z');
const people = {
  'reg-joe': { access: 'Unpaid', stripe_subscription_id: 'sub_joe', p: 'joe' }, 'wa-joe': { access: 'Unpaid', p: 'joe' },
  'reg-nicole': { access: 'Unpaid', stripe_subscription_id: 'sub_nicole', p: 'nicole' }, 'wa-nicole': { access: 'Unpaid', p: 'nicole' },
  'reg-jim': { access: 'Unpaid', stripe_subscription_id: 'sub_nicole', p: 'jim' },
  'wa-beta': { access: 'Beta', beta_expires_at: '2026-12-01', p: 'beta' },
  'wa-new': { access: 'Unpaid', p: 'new' },
};
const mkdb = (events = []) => ({
  enabled: true, events,
  findAllIdentities: async (id) => Object.keys(people).filter((k) => people[k].p === people[id].p),
  getUser: async (id) => people[id],
  getEvents: async () => events,
  recordEvent: async (u, event) => { events.unshift({ event, created_at: new Date() }); },
});
const sub = (o) => ({ status: 'canceled', items: { data: [{ price: { id: 'price_y', unit_amount: 4900, currency: 'usd', recurring: { interval: 'year' } } }] }, ...o });
const plans = {
  sub_joe: stripe.endedPlanFrom(sub({ current_period_end: sec('2027-01-01T09:31:23Z') })),
  sub_nicole: stripe.endedPlanFrom(sub({ current_period_end: sec('2026-12-26T13:33:53Z'), items: { data: [{ price: { id: 'price_m', unit_amount: 500, currency: 'usd', recurring: { interval: 'month' } } }] } })),
};
const endedPlan = async (id) => plans[id];
const state = (a, id, now = NOW, look = endedPlan) => a.accessState(id, { db: mkdb(), now, endedPlan: look });

const tests = [];
const test = (n, f) => tests.push([n, f]);

test('switch off: nobody is paused', async () => assert.strictEqual((await state(load({}), 'wa-nicole')).allowed, true));
test('Nicole, free month over: paused', async () => {
  const s = await state(load(LIST), 'wa-nicole');
  assert.strictEqual(s.allowed, false); assert.strictEqual(s.plan.plan, 'monthly');
});
test('Joe keeps the free days left, then pauses', async () => {
  const a = load(LIST);
  assert.strictEqual((await state(a, 'wa-joe')).reason, 'time-left');
  assert.strictEqual((await state(a, 'wa-joe', new Date('2027-01-01T09:32:00Z'))).allowed, false);
});
test('somebody not on the list is untouched', async () => assert.strictEqual((await state(load(LIST), 'reg-jim')).reason, 'not-on-the-list'));
test('without a list: beta past its date and strangers still get through', async () => {
  const a = load({ ACCESS_ENFORCEMENT: 'on' });
  assert.strictEqual((await state(a, 'wa-beta')).allowed, true);
  assert.strictEqual((await state(a, 'wa-new')).reason, 'never-registered');
  assert.strictEqual((await state(a, 'reg-jim')).allowed, false);
});
test('Stripe cannot say: let through', async () => {
  const a = load(LIST);
  assert.strictEqual((await state(a, 'wa-nicole', NOW, async () => null)).allowed, true);
  assert.strictEqual((await state(a, 'wa-nicole', NOW, async () => { throw new Error('x'); })).allowed, true);
});
test('started again: let through', async () => {
  const a = load(LIST);
  assert.strictEqual((await state(a, 'wa-nicole', NOW, async () => stripe.endedPlanFrom(sub({ status: 'active' })))).allowed, true);
  people['reg-nicole'].access = 'Paid';
  assert.strictEqual((await state(a, 'wa-nicole')).allowed, true);
  people['reg-nicole'].access = 'Unpaid';
});
test('payments failed: the unpaid month is not a free one', () => {
  const p = stripe.endedPlanFrom(sub({ current_period_start: 100, current_period_end: 200, cancellation_details: { reason: 'payment_failed' } }));
  assert.strictEqual(p.accessUntil, 100);
});
test('the notice names the price they chose', () => {
  const a = load(LIST);
  const y = a.pausedText({ first: 'Joe', plan: plans.sub_joe, link: 'L' });
  const m = a.pausedText({ first: 'Nicole', plan: plans.sub_nicole, link: 'L' });
  assert.ok(y.includes('$49 a year') && !y.includes('$5 '), y);
  assert.ok(m.includes('$5 a month') && !m.includes('$49'), m);
  assert.ok(!/988|danger|hurt/i.test(y));
  assert.ok(a.pausedText({ first: 'Joe', plan: { ...plans.sub_joe, theyCanceled: true }, link: 'L' }).includes('We noticed you canceled your subscription, so unfortunately your sponsor is paused.'));
  assert.ok(!y.includes('you canceled'));
  assert.strictEqual(stripe.endedPlanFrom(sub({ cancellation_details: { reason: 'cancellation_requested' } })).theyCanceled, true);
  assert.strictEqual(stripe.endedPlanFrom(sub({ cancellation_details: { reason: 'payment_failed' } })).theyCanceled, false);
});
test('crisis words open it, for 24 hours', async () => {
  const a = load(LIST); const db = mkdb();
  const never = async () => { throw new Error('should not be asked'); };
  assert.strictEqual(await a.needsSponsorNow('wa-nicole', 'I want to die', { db, read: never }), true);
  assert.strictEqual(await a.needsSponsorNow('wa-nicole', 'ok', { db, read: never }), true);
  assert.strictEqual(await a.needsSponsorNow('wa-nicole', 'ok', { db, now: new Date(Date.now() + 25 * 3600e3), read: async () => false }), false);
});
test('the model catches the rest; ordinary talk stays paused; no answer lets through', async () => {
  const a = load(LIST);
  assert.strictEqual(await a.needsSponsorNow('wa-nicole', 'ya no quiero vivir', { db: mkdb(), read: async () => true }), true);
  assert.strictEqual(await a.needsSponsorNow('wa-nicole', 'hey how are you', { db: mkdb(), read: async () => false }), false);
  assert.strictEqual(await a.needsSponsorNow('wa-nicole', 'hey', { db: mkdb(), read: async () => null }), true);
  assert.strictEqual(await a.needsSponsorNow('wa-nicole', 'hey', { db: mkdb(), read: async () => { throw new Error('down'); } }), true);
});
test('the website chat is paused too, with nothing personal in the answer', async () => {
  const a = load(LIST);
  const ask = (id, msg, said) => a.webPause(id, msg, { db: mkdb(), now: NOW, endedPlan, read: async () => said });
  const no = await ask('reg-nicole', 'hello', false);
  assert.strictEqual(no.reason, 'paused'); assert.ok(!/http|\$|nicole/i.test(no.message));
  assert.ok(await ask('wa-nicole', undefined, false));
  assert.strictEqual(await ask('wa-nicole', 'I want to die', false), null);
  assert.strictEqual(await ask('wa-joe', 'hello', false), null);
  assert.strictEqual(await ask('wa-beta', 'hello', false), null);
  const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.ok(src.includes('await access.webPause(userId, (req.body || {}).message, { db })'));
});
test('Spanish, French and German: their language, their price, their link', () => {
  const a = load({});
  for (const [lang, y, m] of [['es', '$49 al año', '$5 al mes'], ['fr', '$49 par an', '$5 par mois'], ['de', '$49 pro Jahr', '$5 pro Monat']]) {
    const t = a.pausedText({ first: 'Joe', plan: { ...plans.sub_joe, theyCanceled: true }, link: 'LINK', lang });
    assert.ok(t.startsWith('Joe, ') && t.includes(y) && t.endsWith('LINK') && !/plan has|sponsor is/.test(t), t);
    assert.ok(a.pausedText({ first: '', plan: plans.sub_nicole, link: 'LINK', lang }).includes(m));
  }
  assert.ok(a.pausedText({ first: 'Joe', plan: plans.sub_joe, link: 'L', lang: 'ja' }).includes('your sponsor is paused'));
});
test('RISK_STRONG matches its twin in server.js', () => {
  const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.strictEqual(String(load({}).RISK_STRONG), /const RISK_STRONG = (\/.*\/i);/.exec(src)[1]);
});
test('the WhatsApp gate asks about a crisis before pausing', () => {
  const src = fs.readFileSync(path.join(__dirname, 'whatsapp.js'), 'utf8');
  assert.ok(src.includes('if (!state.allowed && !(await access.needsSponsorNow(userId, settled.text, { db })))'));
});
test('trial reminder: yearly says $49 a year, monthly unchanged', async () => {
  const b = (plan) => trial.trialEndingBody({ first: 'J', when: '1 January', link: 'L', plan });
  assert.ok(b('annual').includes('$49 a year') && !b('annual').includes('$5'));
  assert.ok(b().includes('the $5 a month plan starts then'));
  const calls = [];
  const db = { getEvents: async () => [], getOrCreateSettingsToken: async () => 'tok', recordEvent: async () => {}, recordOutbound: async () => {} };
  const r = await trial.notifyTrialEnding({
    user: { user_id: 'wa-+1', name: 'Joe' }, trialEndUnix: sec('2027-01-01T09:31:23Z'), plan: 'annual', db, siteUrl: 'S',
    whatsapp: { sendTextReply: async () => { throw new Error('131047'); } },
    metacloud: { enabled: true, sendTemplate: async (...a) => { calls.push(a); return 'id'; } },
  });
  assert.strictEqual(r.via, 'template'); assert.strictEqual(calls[0][1], 'trial_ending_annual');
  assert.deepStrictEqual(calls[0][2], ['Joe', '1 January']);
});
test('the reminder event carries the plan, and a restart is not a new trial', async () => {
  const e = await stripe.handleWebhookEvent({ type: 'customer.subscription.trial_will_end', data: { object: sub({ metadata: { plan: 'annual' }, trial_end: 1 }) } });
  assert.strictEqual(e.plan, 'annual');
  const c = await stripe.handleWebhookEvent({ type: 'checkout.session.completed', data: { object: { created: 1000, metadata: { plan: 'annual', restart: '1', first_charge: '' } } } });
  assert.strictEqual(c.restarted, true); assert.strictEqual(c.firstChargeAt, null);
});

(async () => {
  let pass = 0, fail = 0;
  for (const [n, f] of tests) {
    try { await f(); pass++; console.log(`  ok  ${n}`); } catch (e) { fail++; console.log(`  FAIL ${n}\n       ${e.message}`); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
