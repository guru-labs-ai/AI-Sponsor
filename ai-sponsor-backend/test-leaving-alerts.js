/* The leaving and cancelling messages, after Tosh (9 Dec 2026) and Kiki
   (10 Dec 2026). Run: node test-leaving-alerts.js

   Offline only. Stripe, Slack, Meta and the database are all stubs: nothing
   here can charge, cancel, post or message anybody.

   What is being protected:
   1. A cancel alert says who ended it and what they actually paid, and is
      "Needs attention" only when money went wrong.
   2. Our own cancels carry the label that makes (1) possible.
   3. One deletion request posts once, says whether billing stopped and that
      the deletion runs by itself, and tags people only when they must act.
   4. Somebody outside WhatsApp's 24-hour window gets the approved template,
      for the leaving notice and for the "it is deleted" confirmation, instead
      of a text Meta accepts and then refuses. */
const assert = require('assert');
const fs = require('fs');

let pass = 0, fail = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function stub(rel, exports) {
  const id = require.resolve(rel);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
function fresh(rel) {
  delete require.cache[require.resolve(rel)];
  return require(rel);
}

/* ── A fake Stripe client, so stripe.js can be exercised for real ─────────── */
const stripeCalls = [];
let fakeInvoices = [];
function FakeStripe() {
  return {
    subscriptions: {
      cancel: async (id, params) => { stripeCalls.push({ cancel: id, params }); return { status: 'canceled' }; },
      retrieve: async () => ({ status: 'canceled' }),
    },
    invoices: {
      list: async (q) => { stripeCalls.push({ list: q }); return { data: fakeInvoices }; },
    },
    webhooks: { constructEvent: () => ({}) },
  };
}
stub('stripe', FakeStripe);
process.env.STRIPE_SECRET_KEY = 'sk_test_fake_for_offline_tests';
const stripeModule = fresh('./stripe.js');

/* ── Slack, captured ─────────────────────────────────────────────────────── */
process.env.SLACK_BOT_TOKEN = 'xoxb-test-token';
process.env.SLACK_ALERTS_CHANNEL = 'C_TEST';
let sent = [];
global.fetch = async (url, opts) => {
  sent.push({ url, text: JSON.parse(opts.body).text });
  return { json: async () => ({ ok: true }) };
};
const alerts = fresh('./alerts.js');
const lastText = () => sent[sent.length - 1].text;

/* ── 2. Our cancels carry the label ──────────────────────────────────────── */

test('a cancel from the deletion request is labelled on Stripe', async () => {
  stripeCalls.length = 0;
  await stripeModule.cancelSubscription('sub_1', 'member-deletion');
  assert.deepStrictEqual(stripeCalls[0].params, { cancellation_details: { comment: 'ai-sponsor:member-deletion' } });
});

test('every label our code uses is one the alert knows', async () => {
  for (const by of ['member-stop-paying', 'member-deletion', 'deletion-sweep', 'admin-delete']) {
    stripeCalls.length = 0;
    await stripeModule.cancelSubscription('sub_1', by);
    assert.strictEqual(stripeCalls[0].params.cancellation_details.comment, `ai-sponsor:${by}`);
  }
});

test('no label, or one we do not know, sends no comment at all', async () => {
  stripeCalls.length = 0;
  await stripeModule.cancelSubscription('sub_1');
  await stripeModule.cancelSubscription('sub_1', 'made-up');
  assert.strictEqual(stripeCalls[0].params, undefined);
  assert.strictEqual(stripeCalls[1].params, undefined);
});

test('every cancel site in the code passes a label', async () => {
  const server = fs.readFileSync(require.resolve('./server.js'), 'utf8');
  const deletion = fs.readFileSync(require.resolve('./deletion.js'), 'utf8');
  const calls = (server + deletion).match(/stripeModule\.cancelSubscription\([^)]*\)/g) || [];
  assert.ok(calls.length >= 3, `found ${calls.length} cancel calls`);
  for (const c of calls) assert.ok(/,\s*\S/.test(c), `unlabelled cancel: ${c}`);
});

test('reading who ended it', async () => {
  const e = (details) => stripeModule.endedBy({ cancellation_details: details });
  assert.strictEqual(e({ comment: 'ai-sponsor:member-stop-paying', reason: 'cancellation_requested' }), 'member-stop-paying');
  assert.strictEqual(e({ comment: null, reason: 'cancellation_requested' }), 'stripe-direct');
  // Tosh: cancelled by hand with a free-text note. Not ours, so "in Stripe itself".
  assert.strictEqual(e({ comment: 'Matt 9 Dec 2026: country not open yet', reason: 'cancellation_requested' }), 'stripe-direct');
  assert.strictEqual(e({ comment: 'ai-sponsor:made-up', reason: 'cancellation_requested' }), 'stripe-direct');
  assert.strictEqual(e({ reason: 'payment_failed' }), 'payment-failed');
  assert.strictEqual(e({ reason: 'payment_disputed' }), 'disputed');
  assert.strictEqual(e({}), null);
  assert.strictEqual(stripeModule.endedBy(null), null);
});

test('the cancel webhook carries the subscription id and who ended it', async () => {
  const r = await stripeModule.handleWebhookEvent({
    type: 'customer.subscription.deleted',
    data: { object: {
      id: 'sub_K', customer: 'cus_K', metadata: { plan: 'monthly' }, trial_end: 1796000000,
      canceled_at: 1797000000, ended_at: 1797000000,
      cancellation_details: { comment: 'ai-sponsor:member-stop-paying', reason: 'cancellation_requested' },
    } },
  });
  assert.strictEqual(r.subscriptionId, 'sub_K');
  assert.strictEqual(r.endedBy, 'member-stop-paying');
  assert.strictEqual(r.duringTrial, false);
});

test('paid so far: a $5 month, net of refunds, $0 trial invoices count as nothing', async () => {
  fakeInvoices = [
    { amount_paid: 0, currency: 'usd', charge: null },
    { amount_paid: 500, currency: 'usd', charge: { amount_refunded: 0 } },
  ];
  stripeCalls.length = 0;
  assert.deepStrictEqual(await stripeModule.paidSoFar('sub_K'), { paid: 500, refunded: 0, currency: 'usd' });
  assert.strictEqual(stripeCalls[0].list.subscription, 'sub_K');
  assert.strictEqual(stripeCalls[0].list.status, 'paid');
  fakeInvoices = [{ amount_paid: 500, currency: 'usd', charge: { amount_refunded: 500 } }];
  assert.deepStrictEqual(await stripeModule.paidSoFar('sub_M'), { paid: 500, refunded: 500, currency: 'usd' });
  fakeInvoices = [{ amount_paid: 0, currency: 'usd', charge: null }];
  assert.deepStrictEqual(await stripeModule.paidSoFar('sub_T'), { paid: 0, refunded: 0, currency: 'usd' });
  assert.strictEqual(await stripeModule.paidSoFar(null), null);
});

/* ── 1. The cancel alert ─────────────────────────────────────────────────── */

test("Tosh's case: the team cancelled in Stripe during the trial", async () => {
  sent = [];
  await alerts.cancelled({
    name: 'Tosh', email: 't@example.com', keptAccess: 'Unpaid', duringTrial: true,
    endedBy: 'stripe-direct', paid: { paid: 0, refunded: 0, currency: 'usd' },
  });
  const t = lastText();
  assert.ok(t.includes('*How it ended:* Cancelled in Stripe itself, not through our settings page.'), t);
  assert.ok(t.includes('*Paid so far:* nothing. It ended during the 30 day free trial.'), t);
  assert.ok(!t.includes('They cancelled'), t);
  assert.ok(t.includes('*Severity:* Info'), t);
});

test("Kiki's case: stopped it on the settings page after paying $5", async () => {
  sent = [];
  await alerts.cancelled({
    name: 'Kiki', email: 'k@example.com', keptAccess: 'Unpaid', duringTrial: false,
    endedBy: 'member-stop-paying', paid: { paid: 500, refunded: 0, currency: 'usd' },
  });
  const t = lastText();
  assert.ok(t.includes('*How it ended:* They stopped their plan themselves on their settings page.'), t);
  assert.ok(t.includes('*Paid so far:* $5.00 USD.'), t);
  assert.ok(!t.includes('after the free trial ended'), t);
  assert.ok(t.includes('*Severity:* Info'), t);
});

test('a deletion request cancel points at the separate deletion post', async () => {
  sent = [];
  await alerts.cancelled({ email: 'a@example.com', endedBy: 'member-deletion', paid: { paid: 500, refunded: 0 } });
  assert.ok(lastText().includes('They asked to delete their account, which stops billing straight away. The deletion is posted separately.'), lastText());
});

test('refunds are shown, in full or in part', async () => {
  sent = [];
  await alerts.cancelled({ email: 'a@example.com', endedBy: 'stripe-direct', paid: { paid: 500, refunded: 500, currency: 'usd' } });
  assert.ok(lastText().includes('*Paid so far:* $5.00 USD, all of it refunded.'), lastText());
  await alerts.cancelled({ email: 'a@example.com', endedBy: 'stripe-direct', paid: { paid: 4900, refunded: 900, currency: 'usd' } });
  assert.ok(lastText().includes('*Paid so far:* $49.00 USD, of which $9.00 USD was refunded.'), lastText());
});

test('only money going wrong is Needs attention', async () => {
  for (const [by, want] of [
    ['payment-failed', 'Needs attention'], ['disputed', 'Needs attention'],
    ['member-stop-paying', 'Info'], ['member-deletion', 'Info'], ['admin-delete', 'Info'],
    ['deletion-sweep', 'Info'], ['stripe-direct', 'Info'], [null, 'Info'],
  ]) {
    sent = [];
    await alerts.cancelled({ email: 'a@example.com', endedBy: by });
    assert.ok(lastText().includes(`*Severity:* ${want} · *Owner:* Mariam`), `${by}: ${lastText()}`);
  }
});

test('no "How it ended" line when Stripe did not say', async () => {
  sent = [];
  await alerts.cancelled({ email: 'a@example.com', endedBy: null });
  assert.ok(!lastText().includes('How it ended'), lastText());
});

test('the already-handled version also says who ended it, and stays Info', async () => {
  sent = [];
  await alerts.cancelled({ email: 'a@example.com', handledAt: 1794419640, duringTrial: false, endedBy: 'stripe-direct' });
  const t = lastText();
  assert.ok(t.includes('cancellation already handled'), t);
  assert.ok(t.includes('*How it ended:* Cancelled in Stripe itself'), t);
  assert.ok(t.includes('*Severity:* Info'), t);
});

/* ── 3. The deletion request post ────────────────────────────────────────── */
const leaving = require('./leaving-alert');
const MENTIONS = '<@U0B8NJSJYQH> <@U08V21E9Q8Z>';

test('a repeat tap is recognised; the tap that opened it is not', async () => {
  assert.strictEqual(leaving.isRepeatRequest({ opened: false, status: 'pending' }), true);
  assert.strictEqual(leaving.isRepeatRequest({ opened: true, status: 'pending' }), false);
  assert.strictEqual(leaving.isRepeatRequest({ opened: false, status: 'completed' }), false);
  assert.strictEqual(leaving.isRepeatRequest(null), false);
});

test("Kiki's request: billing stopped, deletes by itself, nothing to do, nobody tagged", async () => {
  const t = leaving.leavingRequestText({
    name: 'Kiki', email: 'k@example.com', scheduledFor: '2026-12-17T03:58:15Z',
    automatic: true, billing: 'stopped', ghlUrl: 'https://ghl/x', mentions: MENTIONS,
  });
  assert.ok(t.includes('*Who:* Kiki (k@example.com)'), t);
  assert.ok(t.includes('*Billing:* stopped today. They were on a paid plan.'), t);
  assert.ok(t.includes('*Their data:* deletes automatically on 17 December 2026.'), t);
  assert.ok(t.includes('Nothing to do.'), t);
  assert.ok(t.includes('*Severity:* Info'), t);
  assert.ok(!t.includes('<@'), 'nobody tagged when nothing has to be done');
  assert.ok(!t.includes('support ticket'), t);
});

test('a free member: nothing to stop', async () => {
  const t = leaving.leavingRequestText({ name: 'Ana', scheduledFor: '2026-12-17T00:00:00Z', automatic: true, billing: 'none', mentions: MENTIONS });
  assert.ok(t.includes('*Billing:* nothing to stop. They had no paid plan.'), t);
  assert.ok(t.includes('*Severity:* Info'), t);
});

test('automatic deletion switched off: someone must run it, people tagged', async () => {
  const t = leaving.leavingRequestText({ name: 'Ana', scheduledFor: '2026-12-17T00:00:00Z', automatic: false, billing: 'none', mentions: MENTIONS });
  assert.ok(t.includes('automatic deletion is switched off, so someone has to run it that day'), t);
  assert.ok(t.includes(MENTIONS), t);
  assert.ok(t.includes('*Severity:* Needs attention'), t);
});

test('billing could not be stopped: people tagged', async () => {
  const t = leaving.leavingRequestText({ name: 'Ana', scheduledFor: '2026-12-17T00:00:00Z', automatic: true, billing: 'failed', mentions: MENTIONS });
  assert.ok(t.includes('*Billing:* could NOT be stopped.'), t);
  assert.ok(t.includes(MENTIONS) && t.includes('Needs attention'), t);
});

test('the request could not be saved: delete by hand, people tagged', async () => {
  const t = leaving.leavingRequestText({ name: 'Ana', scheduledFor: null, automatic: true, billing: 'untouched', mentions: MENTIONS });
  assert.ok(t.includes('nothing is scheduled. Someone has to delete it by hand.'), t);
  assert.ok(t.includes(MENTIONS) && t.includes('Needs attention'), t);
});

test('a made-up placeholder email is not shown as their email', async () => {
  const t = leaving.leavingRequestText({ name: 'wa-+15550001111', email: 'wa--15550001111@no-email.aisponsor', scheduledFor: '2026-12-17T00:00:00Z', automatic: true, billing: 'none' });
  assert.ok(!t.includes('no-email.aisponsor'), t);
});

test('server: a repeat tap returns before any ticket, post, cancel or message', async () => {
  const src = fs.readFileSync(require.resolve('./server.js'), 'utf8');
  const a = src.indexOf("app.post('/api/sponsor-settings/deactivate'");
  const h = src.slice(a, src.indexOf('/* Taking it back.', a));
  const at = (s) => { const i = h.indexOf(s); assert.ok(i > 0, `missing: ${s}`); return i; };
  const repeat = at('leavingAlert.isRepeatRequest(queued)');
  assert.ok(at('db.requestDeletion(') < repeat, 'the queue is asked first');
  for (const later of ["cancelSubscription(subscriptionId, 'member-deletion')", 'ghl.submitSupport(', 'notifyLeavingSlack(', 'notices.sendNotice(']) {
    assert.ok(at(later) > repeat, `${later} must come after the repeat check`);
  }
  assert.ok(at("cancelSubscription(subscriptionId, 'member-deletion')") < at('notifyLeavingSlack('), 'billing is stopped before the post that says so');
  assert.ok(!h.includes("subject: '🔴 Deactivation + data deletion requested'"), 'the old ticket post is gone');
});

/* ── 4. Outside the 24-hour window, the template ─────────────────────────── */

function noticeWorld({ lastAt, templateOk = true }) {
  const texts = [], templates = [], events = [];
  const db = {
    getEvents: async () => [],
    recordEvent: async (uid, ev, detail) => { events.push({ ev, detail }); },
    getOrCreateSettingsToken: async () => 'tok',
  };
  if (lastAt !== 'no-lookup') db.getLastMessageAt = async () => lastAt;
  const whatsapp = { sendTextReply: async (to, body) => { texts.push({ to, body }); return { sid: 'x' }; } };
  const metacloud = {
    enabled: true,
    sendTemplate: async (to, name, params, suffix, lang) => {
      if (!templateOk) throw new Error('(#132001) Template name does not exist in the translation');
      templates.push({ to, name, params, suffix, lang });
      return { sid: 'wamid.t' };
    },
  };
  return { db, whatsapp, metacloud, texts, templates, events };
}
const notices = fresh('./notices.js');
const leavingParams = { when: '17 December', at: '2026-12-17T03:58:15Z', link: 'https://x/#danger', linkSuffix: 'tok#danger' };
const kiki = { user_id: 'reg-1', name: 'Kiki W', phone: '+12038922383' };

test("Kiki's notice: last wrote a month ago, so the leaving template, never a text", async () => {
  const w = noticeWorld({ lastAt: '2026-11-07T14:13:32Z' });
  const r = await notices.sendNotice({ user: kiki, kind: 'leaving_paid', params: leavingParams, key: 'k1', db: w.db, whatsapp: w.whatsapp, metacloud: w.metacloud });
  assert.deepStrictEqual(r, { sent: true, via: 'template' });
  assert.strictEqual(w.texts.length, 0);
  assert.strictEqual(w.templates[0].name, 'leaving_paid_v2');
  assert.deepStrictEqual(w.templates[0].params, ['Kiki', '17 December']);
  assert.strictEqual(w.templates[0].suffix, 'tok#danger');
  assert.strictEqual(w.events[0].detail.via, 'template');
});

test('a free member outside the window gets the free-member template', async () => {
  const w = noticeWorld({ lastAt: null });
  await notices.sendNotice({ user: kiki, kind: 'leaving_beta', params: leavingParams, key: 'k2', db: w.db, whatsapp: w.whatsapp, metacloud: w.metacloud });
  assert.strictEqual(w.templates[0].name, 'leaving_beta_v2');
  assert.strictEqual(w.texts.length, 0);
});

test('inside the window it is still the warm text', async () => {
  const w = noticeWorld({ lastAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() });
  const r = await notices.sendNotice({ user: kiki, kind: 'leaving_paid', params: leavingParams, key: 'k3', db: w.db, whatsapp: w.whatsapp, metacloud: w.metacloud });
  assert.deepStrictEqual(r, { sent: true, via: 'text' });
  assert.strictEqual(w.templates.length, 0);
});

test('cannot tell (no lookup): the text, as before', async () => {
  const w = noticeWorld({ lastAt: 'no-lookup' });
  const r = await notices.sendNotice({ user: kiki, kind: 'leaving_paid', params: leavingParams, key: 'k4', db: w.db, whatsapp: w.whatsapp, metacloud: w.metacloud });
  assert.strictEqual(r.via, 'text');
});

test('outside the window and the template fails: recorded as failed, not as sent, no text', async () => {
  const w = noticeWorld({ lastAt: null, templateOk: false });
  const r = await notices.sendNotice({ user: kiki, kind: 'leaving_paid', params: leavingParams, key: 'k5', db: w.db, whatsapp: w.whatsapp, metacloud: w.metacloud });
  assert.deepStrictEqual(r, { sent: false, reason: 'outside-24h' });
  assert.strictEqual(w.texts.length, 0);
  assert.ok(w.events.some((e) => e.ev === 'notice_failed'));
  assert.ok(!w.events.some((e) => e.ev === 'notice_sent'));
});

/* The sweep, with the real deleteUserIdentity and stubbed db/stripe/ghl, the
   same way test-deletion-sweep.js does it. */
function sweepWorld({ lastAt, templateOk = true }) {
  const log = [];
  const users = { 'reg-1': { user_id: 'reg-1', name: 'Kiki W', phone: '+12038922383', stripe_subscription_id: 'sub_1' } };
  const due = [{ user_id: 'reg-1' }];
  const cancels = [];
  const dbStub = {
    enabled: true,
    releaseStaleDeletions: async () => 0,
    claimDueDeletion: async () => due.shift() || null,
    getUser: async (id) => users[id] || null,
    findAllIdentities: async (id) => [id],
    purgeUserData: async (id) => { log.push('purge'); delete users[id]; },
    markDeletionDone: async () => {},
  };
  if (lastAt !== 'no-lookup') {
    dbStub.getLastMessageAt = async () => { log.push(users['reg-1'] ? 'window-read' : 'window-read-AFTER-purge'); return lastAt; };
  }
  stub('./db.js', dbStub);
  stub('./stripe.js', {
    cancelSubscription: async (id, by) => { cancels.push(by); return 'canceled'; },
    getSubscriptionStatus: async () => 'canceled',
  });
  stub('./ghl.js', { getContact: async () => ({ tags: [] }), removeTags: async () => {}, deleteContact: async () => true });
  const texts = [], templates = [];
  const whatsapp = { sendTextReply: async (to, body) => { log.push('text'); texts.push({ to, body }); } };
  const metacloud = {
    enabled: true,
    sendTemplate: async (to, name, params) => {
      log.push('template');
      if (!templateOk) throw new Error('(#132001) Template name does not exist');
      templates.push({ to, name, params });
    },
  };
  process.env.DELETION_SWEEP = 'on';
  const deletion = fresh('./deletion.js');
  return { deletion, log, texts, templates, cancels, whatsapp, metacloud };
}

test('deletion day, quiet member: the account_deleted template, window read before the purge', async () => {
  const w = sweepWorld({ lastAt: '2026-11-07T14:13:32Z' });
  const out = await w.deletion.runDeletionSweep({ whatsapp: w.whatsapp, metacloud: w.metacloud });
  assert.strictEqual(out.completed, 1);
  assert.ok(w.log.indexOf('window-read') >= 0 && w.log.indexOf('window-read') < w.log.indexOf('purge'), w.log.join(','));
  assert.strictEqual(w.texts.length, 0);
  assert.deepStrictEqual(w.templates, [{ to: 'whatsapp:+12038922383', name: 'account_deleted', params: ['Kiki'] }]);
  assert.ok(w.log.indexOf('template') > w.log.indexOf('purge'), 'told only after it is done');
});

test('deletion day, wrote today: the warm text as before', async () => {
  const w = sweepWorld({ lastAt: new Date().toISOString() });
  await w.deletion.runDeletionSweep({ whatsapp: w.whatsapp, metacloud: w.metacloud });
  assert.strictEqual(w.templates.length, 0);
  assert.strictEqual(w.texts.length, 1);
});

test('template not approved yet: the deletion still completes, nothing else sent', async () => {
  const w = sweepWorld({ lastAt: null, templateOk: false });
  const out = await w.deletion.runDeletionSweep({ whatsapp: w.whatsapp, metacloud: w.metacloud });
  assert.strictEqual(out.completed, 1);
  assert.strictEqual(w.texts.length, 0);
});

test('the sweep and the admin tool label their Stripe cancels differently', async () => {
  const w = sweepWorld({ lastAt: 'no-lookup' });
  await w.deletion.runDeletionSweep({ whatsapp: w.whatsapp, metacloud: w.metacloud });
  const w2 = sweepWorld({ lastAt: 'no-lookup' });
  await w2.deletion.deleteUserIdentity('reg-1', { requestedBy: 'mariam' });
  assert.deepStrictEqual([w.cancels[0], w2.cancels[0]], ['deletion-sweep', 'admin-delete']);
});

test('the template wording kept in code is utility-safe: no link, no ending on a variable', async () => {
  const { DELETED_TEMPLATE, DELETED_TEMPLATE_TEXT } = require('./deletion.js');
  assert.strictEqual(DELETED_TEMPLATE, 'account_deleted');
  assert.ok(!/https?:|www\./.test(DELETED_TEMPLATE_TEXT));
  assert.ok(!/\{\{\d\}\}\s*\.?$/.test(DELETED_TEMPLATE_TEXT));
  assert.ok(!/[—–]/.test(DELETED_TEMPLATE_TEXT), 'no dashes');
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`PASS  ${name}`); pass++; }
    catch (e) { console.log(`FAIL  ${name}\n      ${String(e.message).split('\n').join('\n      ')}`); fail++; }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
