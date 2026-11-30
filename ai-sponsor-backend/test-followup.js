/* The sponsor texting first (followup.js). Offline: the database is a fake.
   Run: node test-followup.js

   What going wrong would look like:
   1. A message at 3am their time, or after WhatsApp's 24 hours, where it fails.
   2. A message to someone who is still talking, or a second one in a row.
   3. A message to someone whose deletion is pending, or who wiped the chat.
   4. The sponsor denying it can write first, right under a message it just wrote. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const followup = require('./followup');

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); passed++; } catch (e) { console.log(`  FAIL ${name}\n       ${e.message}`); failed++; }
}
const H = 3600e3;
const localH = (zone, d) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: 'numeric', hour12: false }).format(d)) % 24;

(async () => {
  await check('the look: at least 3 hours later, inside their day, inside the 24-hour window, at every hour they might write', () => {
    for (const zone of ['Europe/London', 'America/New_York', 'Asia/Hong_Kong', 'America/Los_Angeles']) {
      for (let h = 0; h < 24; h++) {
        const last = new Date(Date.UTC(2026, 10, 16, h, 7));
        const due = followup.pickDueTime(last, zone);
        assert.ok(due, `${zone} ${h}:07 UTC has no slot`);
        const gap = (due - last) / H;
        assert.ok(gap >= 3 && gap <= 23, `${zone} ${h}:07 UTC -> ${gap}h`);
        const lh = localH(zone, due);
        assert.ok(lh >= 9 && lh < 21, `${zone} due at ${lh}:00 local`);
      }
    }
  });

  await check('the look comes about 3 hours later; an evening message waits for the morning', () => {
    // London, 22:00 -> +3h is 1am, so 9am next day.
    assert.strictEqual(followup.pickDueTime(new Date(Date.UTC(2026, 10, 16, 22, 0)), 'Europe/London').toISOString(), '2026-11-17T09:00:00.000Z');
    // London, 09:50 -> 12:50 the same day.
    assert.strictEqual(followup.pickDueTime(new Date(Date.UTC(2026, 10, 16, 9, 50)), 'Europe/London').toISOString(), '2026-11-16T12:50:00.000Z');
  });

  await check('the next day: 16+ hours after their last message, else the latest moment the window allows', () => {
    const nd = (lastH, nowH, zone = 'Europe/London') => {
      const r = followup.pickNextDay(new Date(Date.UTC(2026, 10, 16, lastH, 0)), zone, new Date(Date.UTC(2026, 10, 16, nowH, 0)));
      return r && r.toISOString();
    };
    assert.strictEqual(nd(20, 23), '2026-11-17T12:00:00.000Z', 'evening chat: around midday next day');
    assert.strictEqual(nd(14, 17), '2026-11-17T09:00:00.000Z', 'afternoon chat: the next morning');
    assert.strictEqual(nd(9, 12), '2026-11-16T20:45:00.000Z', 'morning chat: no next-day moment inside 23 hours, so that evening');
    for (const zone of ['Europe/London', 'America/New_York', 'Asia/Tbilisi']) {
      for (let h = 0; h < 24; h++) {
        const last = new Date(Date.UTC(2026, 10, 16, h, 0));
        const now = followup.pickDueTime(last, zone);
        const due = followup.pickNextDay(last, zone, now);
        if (!due) continue;
        assert.ok(due - now >= H, `${zone} ${h}:00: at least an hour after the look`);
        assert.ok(due - last <= 23 * H, `${zone} ${h}:00: inside the window`);
        const lh = localH(zone, due);
        assert.ok(lh >= 9 && lh < 21, `${zone} ${h}:00: due at ${lh}:00 local`);
      }
    }
  });

  await check('only WhatsApp people are planned for, and only on WhatsApp', async () => {
    const calls = [];
    const orig = db.planFollowup, origEnabled = db.enabled;
    db.planFollowup = async (...a) => { calls.push(a); };
    db.enabled = true;
    try {
      await followup.plan('reg-abc', { zone: 'Europe/London', channel: 'whatsapp' });
      await followup.plan('wa-+447700900000', { zone: 'Europe/London', channel: 'web' });
      await followup.plan('wa-+447700900000', { zone: 'Europe/London', channel: 'whatsapp', now: new Date(Date.UTC(2026, 10, 16, 22, 0)) });
    } finally { db.planFollowup = orig; db.enabled = origEnabled; }
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0][0], 'wa-+447700900000');
    assert.strictEqual(new Date(calls[0][2]).toISOString(), '2026-11-17T09:00:00.000Z');
  });

  const now = new Date(Date.UTC(2026, 10, 17, 10, 0));
  const row = { user_id: 'wa-+447700900000', last_user_at: new Date(Date.UTC(2026, 10, 16, 22, 0)) };
  const quiet = { last_user_at: row.last_user_at, last_followup_at: null, last_outbound_at: null, deletion_pending: false };
  await check('writes to someone who went quiet, and to nobody else', () => {
    assert.strictEqual(followup.verdict(row, quiet, now), 'write');
    assert.strictEqual(followup.verdict(row, { ...quiet, deletion_pending: true }, now), 'deletion-pending');
    assert.strictEqual(followup.verdict(row, { ...quiet, last_user_at: new Date(Date.UTC(2026, 10, 17, 8, 0)) }, now), 'they-wrote-since');
    assert.strictEqual(followup.verdict(row, { ...quiet, last_followup_at: new Date(Date.UTC(2026, 10, 15, 12, 0)) }, now), 'too-soon-after-the-last-one');
    assert.strictEqual(followup.verdict(row, { ...quiet, last_outbound_at: new Date(Date.UTC(2026, 10, 17, 9, 0)) }, now), 'we-sent-something-else-recently');
    assert.strictEqual(followup.verdict(row, quiet, new Date(Date.UTC(2026, 10, 17, 22, 0))), 'window-closing');
  });

  await check('the sweep sends, saves it into the conversation, and records it; a skip sends nothing', async () => {
    const saved = { ...db };
    const finished = [], outbound = [], sent = [], after = [];
    Object.assign(db, {
      enabled: true,
      claimDueFollowups: async () => [row, { ...row, user_id: 'wa-+447700900001' }, { ...row, user_id: 'wa-+447700900002' }],
      followupGuards: async () => quiet,
      finishFollowup: async (u, s, n) => { finished.push([u, s, n]); },
      recordOutbound: async (u, id, kind) => { outbound.push([u, id, kind]); },
    });
    try {
      const r = await followup.runSweep({
        write: async (u) => (u.endsWith('0') ? { text: 'How did the call with the bank go?' } : u.endsWith('1') ? { skip: 'nothing natural to pick up' } : { text: 'x' }),
        send: async (phone, text) => { if (phone.endsWith('2')) throw new Error('(#131047) Re-engagement message'); sent.push([phone, text]); return { messageId: 'wamid.TEST' }; },
        after: async (u, t) => { after.push([u, t]); },
      }, { now });
      assert.deepStrictEqual([r.sent, r.skipped, r.failed], [1, 1, 1]);
      assert.deepStrictEqual(sent, [['+447700900000', 'How did the call with the bank go?']]);
      assert.deepStrictEqual(after, [['wa-+447700900000', 'How did the call with the bank go?']]);
      assert.deepStrictEqual(outbound, [['wa-+447700900000', 'wamid.TEST', 'followup']]);
      assert.deepStrictEqual(finished.map((f) => f[1]), ['sent', 'skipped', 'expired']);
    } finally { Object.assign(db, saved); }
  });

  await check('LATER: the look books one more look the next day; the next-day look never waits again', async () => {
    const saved = { ...db };
    const finished = [], moved = [], sent = [], stages = [];
    Object.assign(db, {
      enabled: true,
      claimDueFollowups: async () => [{ ...row, stage: 'look' }, { ...row, user_id: 'wa-+447700900001', stage: 'next-day' }],
      followupGuards: async () => quiet,
      finishFollowup: async (u, s, n) => { finished.push([u, s, n]); },
      rescheduleFollowup: async (u, due) => { moved.push([u, new Date(due).toISOString()]); },
      recordOutbound: async () => {},
    });
    try {
      const r = await followup.runSweep({
        write: async (u, o) => { stages.push([u, o.stage]); return { later: true, zone: 'Europe/London' }; },
        send: async (p, t) => { sent.push([p, t]); return { messageId: 'wamid.TEST' }; },
        after: async () => {},
      }, { now });
      assert.deepStrictEqual(stages, [['wa-+447700900000', 'look'], ['wa-+447700900001', 'next-day']]);
      assert.deepStrictEqual([r.sent, r.later, r.skipped], [0, 1, 1]);
      // last message 22:00 London: the next day's moment is 14:00, 16 hours on
      assert.deepStrictEqual(moved, [['wa-+447700900000', '2026-11-17T14:00:00.000Z']]);
      assert.deepStrictEqual(finished, [['wa-+447700900001', 'skipped', 'nothing to say the next day']]);
      assert.strictEqual(sent.length, 0);
    } finally { Object.assign(db, saved); }
  });

  /* Mariam's test, 26 Nov: a first message went out two seconds before the
     reply to the voice note she had just sent. */
  await check('never on top of a reply still being written: skipped before writing, and again right before sending', async () => {
    const saved = { ...db };
    const finished = [], sent = [];
    Object.assign(db, {
      enabled: true,
      claimDueFollowups: async () => [row],
      followupGuards: async () => quiet,
      finishFollowup: async (u, s, n) => { finished.push([u, s, n]); },
      recordOutbound: async () => {},
    });
    const deps = (onWrite) => ({
      write: async (u) => { if (onWrite) onWrite(u); return { text: 'How did the call with the bank go?' }; },
      send: async (phone, text) => { sent.push([phone, text]); return { messageId: 'wamid.TEST' }; },
      after: async () => {},
    });
    try {
      followup.startAnswering(row.user_id);
      const r1 = await followup.runSweep(deps(), { now });
      assert.deepStrictEqual([r1.sent, r1.skipped], [0, 1], 'their message is still being answered');
      assert.strictEqual(finished[0][2], 'they are writing');
      followup.doneAnswering(row.user_id);
      assert.strictEqual(followup.beingAnswered(row.user_id), false);

      const r2 = await followup.runSweep(deps((u) => followup.startAnswering(u)), { now });
      assert.deepStrictEqual([r2.sent, r2.skipped], [0, 1], 'they wrote while it was being written');
      assert.strictEqual(finished[1][2], 'they wrote while it was being written');
      followup.doneAnswering(row.user_id);

      const r3 = await followup.runSweep(deps(), { now });
      assert.strictEqual(r3.sent, 1, 'once the reply is out, it sends as before');
      assert.strictEqual(sent.length, 1);
    } finally { Object.assign(db, saved); followup.doneAnswering(row.user_id); }
  });

  await check('two quick messages: still marked until both are answered; a stuck mark lapses after ten minutes', () => {
    const u = 'wa-+15550003333';
    followup.startAnswering(u); followup.startAnswering(u);
    followup.doneAnswering(u);
    assert.strictEqual(followup.beingAnswered(u), true, 'the second is still being answered');
    followup.doneAnswering(u);
    assert.strictEqual(followup.beingAnswered(u), false);
    followup.startAnswering(u);
    assert.strictEqual(followup.beingAnswered(u, Date.now() + 11 * 60 * 1000), false);
  });

  await check('WhatsApp marks the person the moment a message arrives and clears it when done', () => {
    const wa = fs.readFileSync(path.join(__dirname, 'whatsapp.js'), 'utf8');
    const start = wa.indexOf('if (!isReaction) followup.startAnswering(answeringId);');
    const iife = wa.indexOf('(async () => {', start);
    assert.ok(start > 0 && iife > start, 'marked before the reply work starts');
    assert.ok(/\} finally \{\s*if \(!isReaction\) followup\.doneAnswering\(answeringId\);\s*\}\s*\}\)\(\);/.test(wa), 'cleared however it ends');
  });

  const dbsrc = fs.readFileSync(path.join(__dirname, 'db.js'), 'utf8');
  const srv = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  await check('the plan is a row that survives restarts, and is wiped with the person or their conversation', () => {
    assert.ok(/CREATE TABLE IF NOT EXISTS sponsor_followups/.test(dbsrc));
    assert.strictEqual((dbsrc.match(/DELETE FROM sponsor_followups WHERE user_id = \$1/g) || []).length, 2, 'purge and start-over');
    assert.ok(/FOR UPDATE SKIP LOCKED/.test(dbsrc), 'two sweeps can never claim the same person');
  });

  await check('every WhatsApp reply plans the next one, and the sweep runs', () => {
    assert.ok(/followup\.plan\(userId, \{ zone: userZone, now: new Date\(\), channel: context && context\.channel \}\)/.test(srv));
    assert.ok(/followup\.maybeSweep\(followupDeps\)/.test(srv) && /followup\.startInterval\(followupDeps\)/.test(srv));
  });

  await check('it reads as the sponsor thinking of them, and the sponsor no longer says it cannot write first', () => {
    assert.ok(/never as someone who read the chat or fixed something/.test(srv));
    assert.ok(/Never apologize for or comment on an earlier reply of yours/.test(srv));
    assert.ok(!/Right now you can't start a conversation, only continue one/.test(srv), 'the old line would deny the message it just sent');
    assert.ok(/You can write to them first, but only within a day of their last message/.test(srv));
    assert.ok(/our last first message is still unanswered/.test(srv), 'never a second message on top of an unanswered one');
    assert.ok(/const saved = await db\.getProfile\(userId\)/.test(srv) && /if \(said\(saved\) \|\| said\(profile\)\)/.test(srv), 'a fresh "do not message me first" must be read from the database, not a stale copy');
  });

  await check('switched off with a test list: only the numbers on it, nobody else', () => {
    const a = followup.allowedBy;
    const list = '+15550001111, 447700900000';
    assert.strictEqual(a('wa-+15550001111', 'off', list), true);
    assert.strictEqual(a('wa-+447700900000', 'off', list), true, 'a number written without + still counts');
    assert.strictEqual(a('wa-+15550002222', 'off', list), false, 'someone not on the list');
    assert.strictEqual(a('wa-+15550001111', 'off', ''), false, 'off with no list is off for everyone');
    assert.strictEqual(a('wa-+15550001111', 'OFF', undefined), false);
    assert.strictEqual(a('reg-abc', 'off', list), false, 'only WhatsApp people');
  });

  await check('the test list skips the 3-day wait; nobody else does', () => {
    const t = followup.onTestListBy;
    assert.strictEqual(t('wa-+15550001111', 'off', '+15550001111'), true);
    assert.strictEqual(t('wa-+15550002222', 'off', '+15550001111'), false, 'not on the list');
    assert.strictEqual(t('wa-+15550001111', 'on', '+15550001111'), false, 'switched on: 3 days for everyone');
    const r = { user_id: 'wa-+15550001111', last_user_at: new Date(Date.UTC(2026, 10, 16, 22, 0)) };
    const g = { last_user_at: r.last_user_at, last_followup_at: new Date(Date.UTC(2026, 10, 16, 12, 0)), last_outbound_at: null, deletion_pending: false };
    const at = new Date(Date.UTC(2026, 10, 17, 10, 0));
    assert.strictEqual(followup.verdict(r, g, at), 'too-soon-after-the-last-one');
    assert.strictEqual(followup.verdict(r, g, at, { minDays: 0 }), 'write');
  });

  await check('switched on: everyone on WhatsApp, the list does not narrow it', () => {
    const a = followup.allowedBy;
    assert.strictEqual(a('wa-+15550002222', 'on', '+15550001111'), true);
    assert.strictEqual(a('wa-+15550002222', undefined, ''), true, 'unset means on, as before');
    assert.strictEqual(a('reg-abc', 'on', ''), false);
  });

  await check('the sponsor decides now, later or never; a fresh plan is never overwritten by an old sweep', () => {
    assert.ok(/Answer only the word LATER when the natural moment is the next day/.test(srv));
    assert.ok(/your answer was thin, vague or missed what they really asked/.test(srv), 'the fuller answer, a few hours later');
    assert.ok(/Something was left hanging between you/.test(srv), 'the light nudge about an open choice');
    assert.ok(/up to about two hundred words, in short paragraphs/.test(srv) && /if \(words\(text\) > 250\) return \{ skip: 'too long for a first message' \};/.test(srv), 'a fuller answer can be longer; past 250 words nothing is sent');
    assert.ok(/if \(\/\^\\W\*LATER\\b\/i\.test\(text\)\) return stage === 'look' \? \{ later: true, zone: userZone \}/.test(srv));
    assert.ok(/Write to them now, never LATER, SKIP or RESEARCH/.test(srv), 'a crisis never waits for tomorrow');
    assert.ok(/If it may not have happened yet \(it is later today, or you do not know when it is\), do not ask how it went/.test(srv), 'never "how did it go" before it happened (29 Nov)');
    assert.ok(/It is now the next day\. Write about what they were going to do or face in words that are right whether or not it has happened yet/.test(srv), 'the next-day message fits either way (1 Dec)');
    assert.ok(/where they are it is now \$\{onTheirClock\(new Date\(\)\)\}\. Write the one message you send them first now, in words that fit whether or not it has happened yet/.test(srv), 'their clock, in words, in the next-day note');
    assert.ok(/if \(stage === 'next-day' && ASKS_HOW_IT_WENT\.test\(text\)\) \{[^}]*return \{ skip: 'asked how it went on the next day' \}; \}/.test(srv), 'the next-day backstop');
    const hw = srv.match(/const ASKS_HOW_IT_WENT = new RegExp\(\[[\s\S]*?\]\.join\('\|'\), 'i'\);/);
    assert.ok(hw, 'ASKS_HOW_IT_WENT found');
    const ASKS_HOW_IT_WENT = new Function(`${hw[0]}; return ASKS_HOW_IT_WENT;`)();
    for (const bad of [
      // all from the live runs of 30 Nov / 1 Dec, and Amanda's on 29 Nov
      'How did the PRG go today, Amanda? Thinking of you walking in with your numbers.',
      'How did the PRG go last night? Thinking about you and that rent gap.',
      "How'd it go yesterday? Been thinking about you walking in there.",
      "Morning Theo. How'd the interview go?",
      'How did it go?',
      'How did the call with your brother go?',
      'Hey Dana. Been thinking about you and that 9am call. How did it go with your brother?',
      'How’d it all go?',
      'How was the call?',
      'Hope it went well with your brother.',
      'Tell me how it went when you can.',
    ]) assert.ok(ASKS_HOW_IT_WENT.test(bad), `not caught: ${bad}`);
    for (const fine of [
      'Morning Nadia. Thinking of you and the PRG today. How are you doing with it?',
      'Thinking of you and that call with your brother. How are you doing with it all?',
      'Been thinking about you and the interview. How are you feeling about it?',
      "How's it sitting with you this morning?",
      'How is the prep going?',
      'Hope you got some good sleep. Go gently today.',
      'How are you feeling going in?',
    ]) assert.ok(!ASKS_HOW_IT_WENT.test(fine), `wrongly caught: ${fine}`);
    assert.ok(/SET status = \$2, note = \$3[\s\S]{0,160}WHERE user_id = \$1 AND status = 'writing'/.test(dbsrc), 'finish only the claimed row');
    assert.ok(/ADD COLUMN IF NOT EXISTS stage TEXT/.test(dbsrc));
  });

  await check('27 Nov: a first message never voices doubt about its own answer', () => {
    assert.ok(/Never tell them you are not certain, want to be straight with them, or cannot say something with confidence\./.test(srv));
    assert.ok(/If you are not sure enough to give them something real, answer only SKIP\./.test(srv));
    assert.ok(!/say plainly what you are not sure of/.test(srv) && !/If something here is unsure, say so plainly/.test(srv), 'the old "say what you are not sure of" lines are gone');
    assert.ok(/if \(VOICES_DOUBT\.test\(text\)\) \{[^}]*return \{ skip: 'it voiced doubt about its answer' \}; \}/.test(srv), 'the code backstop');
    const m = srv.match(/const VOICES_DOUBT = new RegExp\(\[[\s\S]*?\]\.join\('\|'\), 'i'\);/);
    assert.ok(m, 'VOICES_DOUBT found');
    const VOICES_DOUBT = new Function(`${m[0]}; return VOICES_DOUBT;`)();
    for (const bad of [
      "I want to be straight with you, I'm not certain enough about the exact titles to list a stack of them with confidence.",
      "I'm not sure about the exact publisher.",
      "I can't say for sure which edition it is.",
      "I don't want to guess and give you the wrong name.",
      'Maybe double-check that yourself before you buy it.',
    ]) assert.ok(VOICES_DOUBT.test(bad), `not caught: ${bad}`);
    for (const fine of [
      "Been thinking about your Drop the Rock question. It's a Hazelden book by Bill P., Todd W. and Sara S.",
      "I'm not sure how today went for you, so I wanted to ask.",
      'How did the call with your brother go?',
      'You can walk into that meeting tomorrow with confidence.',
      "You don't have to be sure about step three yet. Most people aren't.",
    ]) assert.ok(!VOICES_DOUBT.test(fine), `wrongly caught: ${fine}`);
  });

  await check('looking things up: a small separate step with only the search, never about them, never announced; the sponsor writes with no tools', () => {
    assert.ok(/const FOLLOWUP_SEARCH_TOOL = \{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 \};/.test(srv), 'one plain search, no more (the sifting programs of _20260209 crashed in testing)');
    assert.ok(/const FOLLOWUP_FETCH_TOOL = \{ type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 1, max_content_tokens: 3000 \};/.test(srv), 'at most one page, cut at 3,000 tokens (costs down, 26 Nov)');
    assert.ok(/Open one page from the results only if the results do not already answer the question\. If it will not open, do not try again\./.test(srv));
    assert.ok(/system: RESEARCH_SYSTEM, tools, messages: \[\{ role: 'user', content: q \}\]/.test(srv), 'the research call gets only the search, never their conversation');
    assert.ok(/The search is about the subject only, never about them: no name, no story, nothing that could identify them\./.test(srv));
    assert.ok(/Never tell them you searched online, the internet or the web/.test(srv), 'not announced as an online search');
    assert.ok(/Meeting times and links come only from what you were given in this conversation\./.test(srv));
    assert.ok(/stage === 'look' && FOLLOWUP_SEARCH_ON \? await researchFor\(userId, research\[1\]\) : null/.test(srv), 'never on the next-day look; off switch respected');
    assert.ok(/const ask = \(system, msgs\) => client\.messages\.create\(\{ _kind: 'followup', _who: userId, model: 'claude-opus-4-8', max_tokens: 800, system, messages: msgs \}\);/.test(srv), 'the sponsor itself writes with no tools, so it has nothing to narrate');
    assert.ok(/const followupBlocks = \[\{ type: 'text', text: MASTER_SYSTEM_PROMPT, cache_control: MASTER_CACHE \}\];/.test(srv), 'the instructions come from the shared cache');
    assert.ok(/\{ type: 'text', text: MASTER_SYSTEM_PROMPT, cache_control: MASTER_CACHE \},/.test(srv), 'replies write and read the same shared entry');
    assert.ok(/res\.stop_reason === 'pause_turn'/.test(srv), 'a paused search is carried on, not used half-done');
    assert.ok(/\[\[FOLLOWUP_SEARCH_TOOL, FOLLOWUP_FETCH_TOOL\], \[FOLLOWUP_SEARCH_TOOL\]\]/.test(srv), 'page opening refused: search alone');
    assert.ok(/YOU COULD NOT LOOK IT UP/.test(srv), 'nothing found: the sponsor still writes, from what it knows');
    assert.ok(/return \{ skip: 'it still wanted to look something up' \}/.test(srv));
    // followupTextOf and followupMessageOf, copied out of server.js and run
    const m = srv.match(/function followupTextOf\(res\) \{[\s\S]*?\n\}/);
    const m2 = srv.match(/function followupMessageOf\(res\) \{[\s\S]*?\n\}/);
    assert.ok(m && m2, 'both found');
    const { followupTextOf, followupMessageOf } = new Function(`${m[0]}; ${m2[0]}; return { followupTextOf, followupMessageOf };`)();
    assert.strictEqual(followupTextOf({ content: [
      { type: 'text', text: 'Let me look that up.' },
      { type: 'server_tool_use', name: 'web_search' },
      { type: 'web_search_tool_result', content: [] },
      { type: 'text', text: 'Published by Hazelden, ' },
      { type: 'text', text: 'first edition 1993.', citations: [{}] },
    ] }), 'Published by Hazelden, first edition 1993.', 'research notes: only what came after the search');
    assert.strictEqual(followupMessageOf({ content: [{ type: 'text', text: 'Been thinking more about your question.' }] }), 'Been thinking more about your question.');
    assert.strictEqual(followupMessageOf({ content: [{ type: 'text', text: 'note to self\n<message>LATER</message>' }] }), 'LATER', 'tags, if it ever uses them: only the inside');
  });

  /* 27 Nov independent review, findings 1, 3, 4, 5. */
  await check('review: the hour is checked again when the sweep actually runs (never at night)', async () => {
    const L = followup.laterInTheirDay;
    const last = new Date(Date.UTC(2026, 10, 16, 17, 50)); // London 17:50
    assert.strictEqual(L(last, 'Europe/London', new Date(Date.UTC(2026, 10, 16, 20, 55))), null, '20:55 is still their day');
    assert.strictEqual(L(last, 'Europe/London', new Date(Date.UTC(2026, 10, 16, 21, 5))).toISOString(), '2026-11-17T09:00:00.000Z', 'a sweep at 21:05 moves it to 9am, still inside the window');
    const lastLate = new Date(Date.UTC(2026, 10, 16, 8, 0)); // window closes 07:00 next day
    assert.strictEqual(L(lastLate, 'Europe/London', new Date(Date.UTC(2026, 10, 17, 1, 30))), 'none', 'night, and the window closes before morning');
    assert.strictEqual(L(last, null, new Date(Date.UTC(2026, 10, 17, 1, 30))), null, 'no zone known: unchanged behaviour');

    const saved = { ...db };
    const finished = [], moved = [], sent = [];
    const nightRow = { user_id: 'wa-+447700900000', last_user_at: last, stage: 'look', zone: 'Europe/London' };
    const lateRow = { user_id: 'wa-+447700900001', last_user_at: lastLate, stage: 'look', zone: 'Europe/London' };
    Object.assign(db, {
      enabled: true,
      claimDueFollowups: async () => [nightRow, lateRow],
      followupGuards: async (u) => ({ last_user_at: u.endsWith('0') ? last : lastLate, last_followup_at: null, last_outbound_at: null, deletion_pending: false }),
      finishFollowup: async (u, s, n) => { finished.push([u, s, n]); },
      rescheduleFollowup: async (u, due, stage) => { moved.push([u, new Date(due).toISOString(), stage]); },
      recordOutbound: async () => {},
    });
    try {
      const r = await followup.runSweep({
        write: async () => ({ text: 'should never be written at night' }),
        send: async (p, t) => { sent.push([p, t]); return { messageId: 'x' }; },
        after: async () => {},
      }, { now: new Date(Date.UTC(2026, 10, 17, 1, 30)) });
      assert.strictEqual(sent.length, 0, 'nothing sent at 01:30 their time');
      assert.deepStrictEqual(moved, [['wa-+447700900000', '2026-11-17T09:00:00.000Z', 'look']], 'moved to 9am, same stage');
      assert.deepStrictEqual(finished, [['wa-+447700900001', 'skipped', 'night where they are, and the window closes before morning']]);
      assert.deepStrictEqual([r.sent, r.later, r.skipped], [0, 1, 1]);
    } finally { Object.assign(db, saved); }
  });

  await check('review: a message saved a moment after the plan is not "they wrote since"; a real later one is', () => {
    const planAt = new Date(Date.UTC(2026, 10, 16, 22, 0, 0));
    const r = { user_id: 'wa-+447700900000', last_user_at: planAt };
    const g = (ms) => ({ last_user_at: new Date(planAt.getTime() + ms), last_followup_at: null, last_outbound_at: null, deletion_pending: false });
    const at = new Date(Date.UTC(2026, 10, 17, 10, 0));
    assert.strictEqual(followup.verdict(r, g(5 * 1000), at), 'write', 'saved 5 s after the plan: the same message');
    assert.strictEqual(followup.verdict(r, g(3 * 60 * 1000), at), 'they-wrote-since', 'three minutes later: a new message');
  });

  await check('review: plans wait for the save, a newer plan always wins, and a sweep takes 10', () => {
    assert.ok(/const savedExchange = persistExchange\(userId, updatedHistory, \[/.test(srv));
    assert.ok(/Promise\.resolve\(savedExchange\)\.then\(\(\) => followup\.plan\(/.test(srv), 'planned after the message is saved');
    const pe = srv.match(/function persistExchange\(userId, updatedHistory, newTurns\) \{[\s\S]*?\n\}/);
    assert.ok(pe && /return saved;/.test(pe[0]), 'persistExchange hands back the save');
    assert.ok(/WHERE sponsor_followups\.last_user_at <= EXCLUDED\.last_user_at/.test(dbsrc), 'an older plan never overwrites a newer one');
    assert.ok(/ADD COLUMN IF NOT EXISTS zone TEXT/.test(dbsrc) && /RETURNING user_id, last_user_at, due_at, closes_at, stage, zone/.test(dbsrc));
    assert.ok(/async function claimDueFollowups\(limit = 10\)/.test(dbsrc));
    assert.strictEqual(followup.LOOK_AFTER_H, 3);
  });

  console.log(`\n${failed ? 'FAILED' : 'All good'}: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
