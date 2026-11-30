/* Offline tests: a message whose reply failed is kept (30 Nov 2026).

   28 Nov the API credit ran out. A member's voice note got only the "something
   went wrong" message and was never saved, so the sponsor's next message walked
   past it and she wrote back "Why didn't you answer my previous questions?".
   Now whatsapp.js keeps such a message (with the reply they actually got) when
   the sponsor could not be reached, and server.js plans the next look from it.

   Run: node test-unanswered.js
*/

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// Line endings evened out: a Windows checkout has CRLF.
const wa = fs.readFileSync(path.join(__dirname, 'whatsapp.js'), 'utf8').replace(/\r\n/g, '\n');
const srv = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8').replace(/\r\n/g, '\n');

/* Copied out of whatsapp.js and run, like the other tests here: requiring the
   module would start its API clients. */
const { sponsorUnreachable, FALLBACK_REPLY } = (() => {
  const fb = wa.slice(wa.indexOf('const FALLBACK_REPLY ='), wa.indexOf(';', wa.indexOf('const FALLBACK_REPLY =')) + 1);
  const fn = wa.slice(wa.indexOf('function sponsorUnreachable('), wa.indexOf('\n}\n', wa.indexOf('function sponsorUnreachable(')) + 2);
  // eslint-disable-next-line no-new-func
  return new Function(`${fb}\n${fn}\nreturn { sponsorUnreachable, FALLBACK_REPLY };`)();
})();
assert.ok(wa.includes('  sponsorUnreachable,\n'), 'exported');
const handler = wa.slice(wa.indexOf('async function handleIncomingMessage('), wa.indexOf('/* Send a one-off voice note outside the reply flow.'));

test('an unreachable sponsor counts: out of credit, overloaded, down, rate limited, timed out', () => {
  const credit = Object.assign(new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}'), { status: 400 });
  assert.strictEqual(sponsorUnreachable(credit), true, 'the 28 Nov error');
  assert.strictEqual(sponsorUnreachable(Object.assign(new Error('529 {"type":"overloaded_error"}'), { status: 529 })), true);
  assert.strictEqual(sponsorUnreachable(Object.assign(new Error('500 Internal server error'), { status: 500 })), true);
  assert.strictEqual(sponsorUnreachable(Object.assign(new Error('429 rate_limit_error'), { status: 429 })), true);
  assert.strictEqual(sponsorUnreachable(new Error('Connection error.')), true);
  assert.strictEqual(sponsorUnreachable(new Error('Request timed out.')), true);
  assert.strictEqual(sponsorUnreachable(new Error('fetch failed')), true);
  assert.strictEqual(sponsorUnreachable(new Error('read ECONNRESET')), true);
});

test('anything about the message itself does not count, so it can never poison their history', () => {
  assert.strictEqual(sponsorUnreachable(Object.assign(new Error('400 {"type":"invalid_request_error","message":"messages: text content blocks must be non-empty"}'), { status: 400 })), false);
  assert.strictEqual(sponsorUnreachable(new TypeError("Cannot read properties of undefined (reading 'content')")), false);
  assert.strictEqual(sponsorUnreachable(null), false);
  assert.strictEqual(sponsorUnreachable(undefined), false);
});

test('whatsapp.js notes what went to the sponsor right before asking, and that it answered right after', () => {
  const heardAt = handler.indexOf('heard = userMessageText;');
  const askAt = handler.indexOf('await getSponsorReply(userId, userMessageText, ctx);');
  const answeredAt = handler.indexOf('answered = true;');
  assert.ok(heardAt > 0 && askAt > heardAt && answeredAt > askAt, 'heard, then ask, then answered');
  assert.ok(answeredAt - askAt < 120, 'answered is set straight after the reply comes back');
  assert.ok(handler.indexOf('let heard = null;') < handler.indexOf('(async () => {'), 'declared outside the try, readable in the catch');
});

test('the catch keeps it only when the apology went out, nothing was saved yet, and the sponsor was unreachable', () => {
  const c = handler.slice(handler.indexOf("console.error('[WhatsApp] Error processing message:'"));
  const sendAt = c.indexOf('await sendTextReply(fromPhone, FALLBACK_REPLY);');
  const sentAt = c.indexOf('fallbackSent = true;');
  const keepAt = c.indexOf('hooks.keepUnanswered(answeringId, heard,');
  assert.ok(sendAt > 0 && sentAt > sendAt && keepAt > sentAt, 'apology first, then kept');
  const guard = c.slice(c.lastIndexOf('if (', keepAt), keepAt);
  for (const part of ['fallbackSent', 'heard', '!answered', '!isReaction', 'sponsorUnreachable(err)', "typeof hooks.keepUnanswered === 'function'"]) {
    assert.ok(guard.includes(part), `guard has ${part}`);
  }
  assert.ok(c.includes('sentText: FALLBACK_REPLY'), 'saved with the words they actually got');
  assert.ok(/catch \(keepErr\)/.test(c), 'a failed save never throws out of the catch');
});

test('handleIncomingMessage still works with three arguments (hooks optional)', () => {
  assert.ok(wa.includes('async function handleIncomingMessage(req, getSponsorReply, expressApp, hooks = {})'));
});

test('server.js hands the hook to both webhook routes', () => {
  assert.ok(srv.includes('whatsapp.handleIncomingMessage(req, getSponsorReply, app, whatsappHooks)'), 'Twilio route');
  assert.ok(srv.includes('.handleIncomingMessage({ metaMessage }, getSponsorReply, app, whatsappHooks)'), 'Meta route');
  assert.ok(srv.includes('const whatsappHooks = { keepUnanswered: keepUnansweredMessage };'));
});

/* keepUnansweredMessage, copied out of server.js and run against stubs. */
function loadKeep(stubs) {
  const start = srv.indexOf('async function keepUnansweredMessage(');
  const end = srv.indexOf('const whatsappHooks =', start);
  const body = srv.slice(start, end);
  const names = Object.keys(stubs);
  // eslint-disable-next-line no-new-func
  return new Function(...names, `${body}\nreturn keepUnansweredMessage;`)(...names.map((n) => stubs[n]));
}
function stubs({ cached = null } = {}) {
  const calls = [];
  const conversations = new Map();
  if (cached) conversations.set('wa-+15550001111', cached);
  return {
    calls,
    conversations,
    loadSession: async () => ({ profile: { zone: 'America/Chicago' } }),
    db: {
      stampTime: (m, at) => ({ ...m, at: at.toISOString() }),
      appendMessages: async (uid, turns) => { calls.push(['append', uid, turns]); },
    },
    lastReplyAskedSomething: new Map([['wa-+15550001111', true]]),
    timezones: { validZone: (z) => z || null, zoneForPhone: () => 'America/New_York' },
    followup: { plan: async (uid, opts) => { calls.push(['plan', uid, opts]); } },
  };
}

test('it saves their message and the apology, in that order, then plans the next look', async () => {
  const s = stubs({ cached: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'earlier reply' }] });
  const keep = loadKeep(s);
  await keep('wa-+15550001111', 'why is this happening?', { viaVoice: true, sentText: FALLBACK_REPLY });
  const [append, plan] = s.calls;
  assert.strictEqual(append[0], 'append');
  assert.deepStrictEqual(append[2], [
    { role: 'user', content: 'why is this happening?', medium: 'voice' },
    { role: 'assistant', content: FALLBACK_REPLY, medium: 'text' },
  ]);
  assert.strictEqual(plan[0], 'plan', 'planned after the save');
  assert.strictEqual(plan[2].zone, 'America/Chicago', 'their own zone wins over the phone');
  assert.strictEqual(plan[2].channel, 'whatsapp');
  const h = s.conversations.get('wa-+15550001111');
  assert.strictEqual(h.length, 4, 'the copy in memory has both turns too');
  assert.deepStrictEqual(h.slice(-2).map((m) => m.role), ['user', 'assistant'], 'still alternates');
  assert.strictEqual(s.lastReplyAskedSomething.get('wa-+15550001111'), false);
});

test('nothing in memory yet: only the database is written (the next load reads it from there)', async () => {
  const s = stubs();
  await loadKeep(s)('wa-+15550001111', 'hello?', { sentText: FALLBACK_REPLY });
  assert.strictEqual(s.conversations.has('wa-+15550001111'), false);
  assert.strictEqual(s.calls[0][2][0].medium, 'text');
});

test('nothing is saved without the message or without what they got back', async () => {
  const s = stubs();
  const keep = loadKeep(s);
  await keep('wa-+15550001111', '', { sentText: FALLBACK_REPLY });
  await keep('wa-+15550001111', 'hello?', {});
  await keep('', 'hello?', { sentText: FALLBACK_REPLY });
  assert.strictEqual(s.calls.length, 0);
});

test('the sponsor\'s next look answers it, without talking about what went wrong', () => {
  const w = srv.slice(srv.indexOf('async function writeFollowup('));
  assert.ok(w.includes('const unanswered = !!(whatsapp && lastTurn.content === whatsapp.FALLBACK_REPLY);'));
  const line = w.slice(w.indexOf('(unanswered'), w.indexOf("    : '') });", w.indexOf('(unanswered')));
  assert.ok(/never LATER/.test(line) && /answer what they said/.test(line), 'answer now');
  assert.ok(/Do not mention what went wrong and do not apologize/.test(line), 'no glitch talk (Mariam, 15 Nov)');
  // writeFollowup only writes when the last turn is ours: the kept apology is.
  assert.ok(w.includes("if (!lastTurn || lastTurn.role !== 'assistant') return { skip: 'their last message has no reply yet' };"));
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok  ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
