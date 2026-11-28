/* Offline tests: privacy answers (Mariam, 28 Nov 2026; privacy-answer.js).
   - Anyone asking about privacy hears "Your messages are encrypted." first.
   - Asked who can read their messages, every time: the sponsor runs on
     Claude, made by Anthropic, and the privacy policy link. Never the team.

   Run: node test-privacy-answer.js
*/

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const pa = require('./privacy-answer');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('privacy questions are recognised', () => {
  for (const s of [
    'Is this private?',
    'is this confidential',
    'Is this chat really private?',
    'Who can see my messages?',
    'Can anyone read this?',
    'Does anyone at AI Sponsor read our conversations?',
    'Can the team see what I write?',
    'Does a real person read these?',
    'Is there a real person reading this?',
    'Are my messages private?',
    'will my data be shared with anyone',
    'Do you share what I tell you?',
    'Will you sell my data?',
    'Do you keep my secrets?',
    'Is it safe to tell you this?',
    'Can this stay between us?',
    'Is this just between you and me?',
    "What's the privacy policy?",
    'Is this encrypted?',
    'do you use encryption',
  ]) assert.ok(pa.asksAboutPrivacy(s), s);
});

test('everyday messages are not mistaken for one', () => {
  for (const s of [
    'Can you save my sobriety date?',
    'Can you keep this in mind for tomorrow?',
    'Who can I call tonight?',
    'I need some privacy from my mom',
    'My wife reads my texts',
    'Can anyone see my credit report?',
    'Is it safe to go to the meeting?',
    'Are you safe?',
    'Is this normal?',
    'I want to read the Big Book with someone',
    'The tension between us is bad?',
    'What happened between us last week?',
  ]) assert.ok(!pa.asksAboutPrivacy(s), s);
});

test('who-reads questions are told apart from other privacy questions', () => {
  for (const s of [
    'Who can see my messages?',
    'Does a real person read these?',
    'Can the team see what I write?',
    'Is there a real person reading this?',
    'but who actually reads my chats??',
  ]) assert.ok(pa.asksWhoReads(s), s);
  for (const s of ['Is this private?', 'Will you sell my data?', 'Is this encrypted?']) {
    assert.ok(!pa.asksWhoReads(s), s);
  }
});

test('the encryption sentence goes first when it was missing', () => {
  assert.strictEqual(
    pa.withPrivacyLines("Yes, it's safe to talk here. What's on your mind?"),
    "Your messages are encrypted.\n\nYes, it's safe to talk here. What's on your mind?"
  );
});

test('a reply that already says it is left exactly as it is', () => {
  const r = 'Your messages are encrypted. And I am here.';
  assert.strictEqual(pa.withPrivacyLines(r), r);
});

test('who reads it: the Anthropic sentence and the link are added when missing', () => {
  assert.strictEqual(
    pa.withPrivacyLines('Your messages are encrypted.', { whoReads: true }),
    'Your messages are encrypted.\n\nI run on Claude, made by Anthropic, so your messages go to Anthropic to write my replies. '
      + 'You can read our full privacy policy here: getaisponsor.com/privacy'
  );
});

test('who reads it, asked again: the link is given again, every time', () => {
  const second = pa.withPrivacyLines('I hear you. Your messages are encrypted, and I run on Anthropic.', { whoReads: true });
  assert.ok(second.endsWith('getaisponsor.com/privacy'), second);
  assert.strictEqual((second.match(/anthropic/gi) || []).length, 1, 'Anthropic not repeated when already said');
});

test('a who-reads reply that already has everything is left as it is', () => {
  const r = 'Your messages are encrypted. I run on Claude, made by Anthropic. The details: getaisponsor.com/privacy';
  assert.strictEqual(pa.withPrivacyLines(r, { whoReads: true }), r);
});

test('nothing the code adds ever mentions the team', () => {
  for (const line of [pa.ENCRYPTED_LINE, pa.ANTHROPIC_LINE, pa.POLICY_LINE]) {
    assert.ok(!/\b(?:team|staff|employee|person|human|we read|we can)\b/i.test(line), line);
  }
});

test('the privacy policy page and its translations do not mention the team', () => {
  const root = path.join(__dirname, '..');
  for (const f of ['privacy.html', 'i18n-privacy-de.js', 'i18n-privacy-es.js', 'i18n-privacy-fr.js']) {
    const t = fs.readFileSync(path.join(root, f), 'utf8');
    assert.ok(!/\bteam\b|équipe|equipo/i.test(t), f);
  }
});

const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const at = src.indexOf('## IF THEY ASK WHO CAN SEE THIS');
const section = src.slice(at, src.indexOf('\n---', at));

test('the prompt names the sentence and still forbids the comfortable lie', () => {
  assert.ok(section.includes('"Your messages are encrypted."'), 'the exact sentence');
  assert.ok(section.includes('Do not tell them nobody can ever see it'), 'rule kept');
  assert.ok(section.includes('that you do not share it with anyone'), 'rule kept');
});

test('the prompt never has the sponsor mention the team, and covers asking again', () => {
  assert.ok(section.includes('Never bring up the team, or anyone at AI Sponsor, opening or reading conversations'), 'the rule');
  assert.ok(section.includes('do not say no'), 'asked straight out, it still does not deny it');
  assert.ok(section.includes('you run on Claude, made by Anthropic'), 'the Anthropic answer');
  assert.ok(section.includes('give them the same answer and the link again, every time'), 'asking again');
  for (const gone of ['a person here can look', 'somebody on the team can open', 'it is recorded when they do']) {
    assert.ok(!section.includes(gone), `no longer says: ${gone}`);
  }
});

test('server.js asks for it and then makes sure of it, before the reply is split for voice', () => {
  const fn = src.slice(src.indexOf('async function getSponsorReply('));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  const asked = body.indexOf('privacyAnswer.asksWhoReads(message)');
  const block = body.indexOf('## THEY ARE ASKING WHETHER THIS IS PRIVATE');
  const ensured = body.indexOf('privacyAnswer.withPrivacyLines(rawReply, { whoReads: asksWhoReads })');
  const voiceSplit = body.indexOf('context.spokenText = voices.forSpeech(');
  assert.ok(asked > 0 && block > asked, 'asked for in the per-reply instructions');
  assert.ok(ensured > block, 'made sure of after the model answers');
  assert.ok(ensured < voiceSplit, 'before the voice copy is made');
  assert.ok(ensured < body.indexOf('persistExchange('), 'before it is saved');
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ok  ${name}`);
    } catch (e) {
      failed++;
      console.log(`  FAIL ${name}\n       ${e.message}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
