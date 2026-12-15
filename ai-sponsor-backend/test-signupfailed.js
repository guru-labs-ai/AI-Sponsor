/* Offline tests for "the sign-up WhatsApp message did not arrive".
   Nothing here reaches Slack, Meta or the database.

   Run: node test-signupfailed.js
*/
process.env.SLACK_BOT_TOKEN = 'xoxb-test';
delete process.env.SLACK_CUSTOMER_CHANNEL;
delete process.env.SLACK_ALERTS_CHANNEL;

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const posts = [];
let slackOk = true;
global.fetch = async (url, opts) => {
  posts.push(JSON.parse(opts.body));
  return { json: async () => (slackOk ? { ok: true, ts: '1' } : { ok: false, error: 'channel_not_found' }) };
};

const alerts = require('./alerts');
const { onStatus, onSendResult, EVENT } = require('./signupfailed');

const USER = 'wa-+14155550123';
const PERSON = {
  user_id: USER, name: 'Sam', email: 'sam@mail.test', phone: '+14155550123', ghl_contact_id: 'ghl1',
  program: 'AA', stage: 'Just starting out', sponsor_name: 'Walter',
};

function fakeDb({ owner = { user_id: USER, kind: 'signup' }, ownerAfter = 0, history = [], person = PERSON } = {}) {
  const events = [];
  let looks = 0;
  return {
    events,
    looks: () => looks,
    outboundOwner: async () => { looks++; return looks > ownerAfter ? owner : null; },
    hasEvent: async (id, ev) => events.some((e) => e.id === id && e.ev === ev),
    recordEvent: async (id, ev, detail) => { events.push({ id, ev, detail }); },
    getHistory: async () => history,
    getUser: async () => person,
  };
}

const failed = { wamid: 'wamid.X', status: 'failed', errorCode: 131026, errorTitle: 'Message undeliverable' };
const waits = [0, 1, 1];
const run = (db, status = failed) => onStatus({ db, alerts, status, waits });

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('a bounced sign-up message posts one alert to #realtime-alerts, tagging Mariam', async () => {
  const db = fakeDb();
  const r = await run(db);
  assert.strictEqual(r.alerted, true);
  assert.strictEqual(posts.length, 1);
  assert.strictEqual(posts[0].channel, 'C0CANT8BT17');
  const t = posts[0].text;
  assert.ok(t.includes('WhatsApp welcome did not arrive'));
  assert.ok(t.includes('<@U0B8NJSJYQH>'));
  assert.ok(t.includes('Sam (sam@mail.test)'));
  assert.ok(t.includes('+14155550123'));
  assert.ok(t.includes('Most likely it is not on WhatsApp, or it has a typo'));
  assert.ok(t.includes('Needs attention'));
  assert.ok(t.includes('/contacts/detail/ghl1|View in GHL'));
  assert.strictEqual(db.events[0].ev, EVENT);
});

test('it says nothing about their programme, stage or sponsor, and gives no WhatsApp link', async () => {
  await run(fakeDb());
  assert.ok(!/\bAA\b|Just starting out|Walter|wa\.me/.test(posts[0].text), posts[0].text);
});

test('the same failure reported again does not post again', async () => {
  const db = fakeDb();
  await run(db);
  const again = await run(db);
  assert.strictEqual(again.reason, 'already-told');
  assert.strictEqual(posts.length, 1);
});

test('two copies arriving at the same moment post once', async () => {
  const db = fakeDb();
  await Promise.all([run(db), run(db)]);
  assert.strictEqual(posts.length, 1);
});

test('sent, delivered and read post nothing and never look anything up', async () => {
  const db = fakeDb();
  for (const status of ['sent', 'delivered', 'read']) await run(db, { wamid: 'wamid.X', status });
  assert.strictEqual(posts.length, 0);
  assert.strictEqual(db.looks(), 0);
});

test('a failed weekly note or check-in stays quiet', async () => {
  for (const kind of ['weekly', 'followup', 'trial_ending', 'payment_received']) {
    const r = await run(fakeDb({ owner: { user_id: USER, kind } }));
    assert.strictEqual(r.reason, 'not-the-sign-up-message');
  }
  assert.strictEqual(posts.length, 0);
});

test('a failed ordinary reply stays quiet', async () => {
  const r = await run(fakeDb({ owner: null }));
  assert.strictEqual(r.reason, 'not-tracked');
  assert.strictEqual(posts.length, 0);
});

test('a failure that arrives before we wrote the message down is still caught', async () => {
  const db = fakeDb({ ownerAfter: 2 });
  const r = await run(db);
  assert.strictEqual(r.alerted, true);
  assert.strictEqual(db.looks(), 3);
});

test('no alert when they have already written to their sponsor', async () => {
  const r = await run(fakeDb({ history: [{ role: 'user', content: 'hi' }] }));
  assert.strictEqual(r.reason, 'already-talking');
  assert.strictEqual(posts.length, 0);
});

test('another kind of failure says what WhatsApp said', async () => {
  await run(fakeDb(), { ...failed, errorCode: 131049, errorTitle: 'Not delivered' });
  assert.ok(posts[0].text.includes('WhatsApp said "Not delivered" (131049)'));
  assert.ok(!posts[0].text.includes('typo'));
});

test('a message Meta refuses on the spot alerts too', async () => {
  const r = await onSendResult({ db: fakeDb(), alerts, userId: USER, result: { sent: false, reason: 'error', error: 'template not found' } });
  assert.strictEqual(r.alerted, true);
  assert.ok(posts[0].text.includes('template not found'));
});

test('people who were never meant to get the message do not alert', async () => {
  for (const reason of ['no-phone', 'not-whatsapp', 'returning', 'qa-test', 'already-talking', 'already-sent', 'number-belongs-to-someone-else', 'meta-off']) {
    await onSendResult({ db: fakeDb(), alerts, userId: USER, result: { sent: false, reason } });
  }
  await onSendResult({ db: fakeDb(), alerts, userId: USER, result: { sent: true, wamid: 'w' } });
  await onSendResult({ db: fakeDb(), alerts, userId: USER, result: undefined });
  assert.strictEqual(posts.length, 0);
});

test('when Slack refuses, it is not marked as told, so the next report tries again', async () => {
  const db = fakeDb();
  slackOk = false;
  const r = await run(db);
  assert.strictEqual(r.reason, 'slack-refused');
  assert.strictEqual(db.events.length, 0);
  slackOk = true;
  assert.strictEqual((await run(db)).alerted, true);
});

test('a database that is down never throws into the webhook', async () => {
  const db = fakeDb();
  db.outboundOwner = async () => { throw new Error('database is down'); };
  assert.strictEqual((await run(db)).reason, 'error');
});

test('a person we cannot look up still gets an alert, with their number', async () => {
  await run(fakeDb({ person: null }));
  assert.ok(posts[0].text.includes('+14155550123'));
});

test('the server calls it from both places', async () => {
  const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.ok(/signupFailed\.onStatus\(\{ db, alerts, status: s \}\)/.test(server));
  assert.ok(/\}\)\.then\(\(result\) => signupFailed\.onSendResult\(\{ db, alerts, userId: waId, result \}\)\)/.test(server));
  assert.strictEqual(typeof require('./db').outboundOwner, 'function');
});

(async () => {
  let bad = 0;
  console.warn = () => {};
  for (const [name, fn] of tests) {
    posts.length = 0; slackOk = true;
    try { await fn(); console.log('ok   ' + name); } catch (e) { bad++; console.log('FAIL ' + name + '\n     ' + e.message); }
  }
  console.log(`\n${tests.length - bad} passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
})();
