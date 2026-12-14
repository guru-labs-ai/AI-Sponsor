/* Offline tests: the website chat answers only someone with an account.
   Run: node test-weblock.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const weblock = require('./weblock');

const accounts = new Set(['reg-member-1', 'wa-+12035550123']);
const db = { enabled: true, getUser: async (id) => (accounts.has(id) ? { user_id: id } : null) };
const noWait = async () => {};

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}

(async () => {
  await t('a member with an account is answered', async () => {
    assert.strictEqual(await weblock.refusal('reg-member-1', { db, wait: noWait }), null);
  });
  await t('a WhatsApp member with an account is answered too', async () => {
    assert.strictEqual(await weblock.refusal('wa-+12035550123', { db, wait: noWait }), null);
  });
  await t('someone who never signed up is told to sign up, with the page', async () => {
    const r = await weblock.refusal('web-6f1c2d3e', { db, wait: noWait });
    assert.strictEqual(r.reason, 'not_signed_up');
    assert.ok(r.message.includes('https://getaisponsor.com/ai-sponsor-registration.html'), r.message);
  });
  await t('a deleted member (14 Dec: the old ids of the member locked out) is refused', async () => {
    assert.ok(await weblock.refusal('reg-2ad4481c-3909-476d-9321-0d29b40de1ec', { db, wait: noWait }));
    assert.ok(await weblock.refusal('wa-+254700000000', { db, wait: noWait }));
  });
  await t('a brand new member whose account lands a moment late is answered (second look)', async () => {
    let calls = 0;
    const slow = { enabled: true, getUser: async () => (++calls > 1 ? { user_id: 'reg-new' } : null) };
    let waited = 0;
    assert.strictEqual(await weblock.refusal('reg-new', { db: slow, wait: async (ms) => { waited = ms; } }), null);
    assert.strictEqual(waited, weblock.SECOND_LOOK_MS);
  });
  await t('team test runs with the admin key are let through', async () => {
    assert.strictEqual(await weblock.refusal('web-anything', { db, adminOk: true, wait: noWait }), null);
  });
  await t('a database blip never locks a member out', async () => {
    const down = { enabled: true, getUser: async () => { throw new Error('connection terminated'); } };
    const warn = console.warn; console.warn = () => {};
    try { assert.strictEqual(await weblock.refusal('reg-member-1', { db: down, wait: noWait }), null); } finally { console.warn = warn; }
  });
  await t('without a database (local runs) nothing is refused', async () => {
    assert.strictEqual(await weblock.refusal('web-x', { db: { enabled: false }, wait: noWait }), null);
  });
  await t('the log never shows a whole phone number', async () => {
    assert.strictEqual(weblock.maskId('wa-+254727787083'), 'wa-…7083');
  });
  await t('all three website chat routes check it before doing anything', async () => {
    const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
    for (const route of ["app.post('/api/session'", "app.post('/api/first-message'", "app.post('/api/chat'"]) {
      const at = src.indexOf(route);
      assert.ok(at > 0, route);
      const body = src.slice(at, at + 600);
      assert.ok(/await webChatLocked\(req, res, userId/.test(body), `${route} is not locked`);
      assert.ok(body.indexOf('webChatLocked') < (body.indexOf('userProfiles.set') === -1 ? Infinity : body.indexOf('userProfiles.set')), `${route} saves before it checks`);
    }
  });
  await t('the refusal reaches the page in the same stream as a reply', async () => {
    const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
    const fn = src.slice(src.indexOf('async function webChatLocked'), src.indexOf('async function webChatLocked') + 1200);
    assert.ok(fn.includes("res.write(`data: ${JSON.stringify({ text: no.message })}"), 'not sent as a message');
    assert.ok(fn.includes("res.write('data: [DONE]"), 'stream not closed');
  });
  await t('no dashes in what a visitor reads', async () => {
    assert.ok(!/[—–]/.test(weblock.NOT_SIGNED_UP));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
