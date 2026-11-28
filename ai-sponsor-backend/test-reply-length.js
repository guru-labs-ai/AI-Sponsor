/* ─── Replies the length a person would actually write ───────────────────────
   Run: node test-reply-length.js

   WHY THIS EXISTS. 573 real replies were measured out of the live database on
   9 Sep 2026:

     the person   median  16 words
     the sponsor  median 116 words

   Seven times what it was answering, every time. 83% ran to three or more
   paragraphs, only 5% were short, 58% ended with a question. A beta member said
   they could still feel it was an AI, and that shape is why: it gives itself
   away before anybody reads a sentence.

   ⭐ THE PROMPT HAD ALREADY ASKED FOR ALL OF THIS and was followed about 5% of
   the time. What worked in the same prompt were the hard bans: "no em dashes,
   ever" got em dashes to 1%. So length and the question habit moved out of
   prose and into the routing layer, and this file guards them.

   Lifts the real functions out of server.js rather than copying them, the same
   way test-reactions.js lifts deservesReaction. Requiring server.js would start
   a listener, and a second copy is a copy that drifts.                        */

const assert = require('assert');
const fs = require('fs');

const src = fs.readFileSync(require.resolve('./server.js'), 'utf8');
const body = src.slice(
  src.indexOf('const CRISIS_RESOURCE ='),
  src.indexOf('/* ── What they put on your messages')
);
const { replyBudget, dropTrailingQuestion, words, SAFETY_QUESTION, SAFETY_ANSWER, ASKS_ABOUT_GOD, RISK_STRONG, RISK_SOFT, stripPetNames } = new Function(
  `${body.replace(/console\.log\([^)]*\);/g, '')}; return { replyBudget, dropTrailingQuestion, words, SAFETY_QUESTION, SAFETY_ANSWER, ASKS_ABOUT_GOD, RISK_STRONG, RISK_SOFT, stripPetNames };`
)();

let passed = 0, failed = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); passed++; }
  catch (e) { console.log(`  FAIL ${name}\n       ${e.message}`); failed++; }
}
const say = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');

console.log('\n── The budget follows the person, not a fixed size ──');

check('a one line message does not earn three paragraphs', () => {
  const b = replyBudget(say(16), { history: [] });          // the real median
  assert.ok(b.target <= 40, `target was ${b.target} for a 16 word message`);
  assert.ok(b.target >= 12, `target was ${b.target}, too small to say anything`);
});

check('a long message earns a longer reply', () => {
  const short = replyBudget(say(10), { history: [] });
  const long = replyBudget(say(120), { history: [] });
  assert.ok(long.target > short.target, `${long.target} should beat ${short.target}`);
});

check('but never an essay, however much they wrote', () => {
  const b = replyBudget(say(600), { history: [] });
  assert.ok(b.target <= 110, `target ran to ${b.target}`);
});

check('a real question earns room to answer it', () => {
  const plain = replyBudget(say(12), { history: [] });
  const asked = replyBudget('what should I expect from step two?', { history: [] });
  assert.ok(asked.target > plain.target, 'a question should not be answered in eight words');
});

check('an ask without a question mark is still an ask (15 Nov scan: one-liners to real requests)', () => {
  const plain = replyBudget('we went for a walk and talked', { history: [] });
  for (const ask of ['I want you to help me find my way back to God.', 'Need some support sticking to three meals a day',
    'Pray with me', 'Help me write to my landlord', 'tell me about step 3', 'Can you share something from DA literature']) {
    const b = replyBudget(ask, { history: [] });
    assert.ok(b.target > plain.target, `"${ask}" got ${b.target}, same as small talk`);
  }
});

check('small talk and feelings stay short, so asking about them is still the reply', () => {
  for (const s of ['ok thanks', 'I went to the meeting, it was good', 'I feel blank', 'I had a horrible day at work']) {
    assert.ok(replyBudget(s, { history: [] }).target <= 15, `"${s}" was given room for a speech`);
  }
});

/* 21 Nov review of the first AA group sign-ups. The wording of the first two
   below is the shape of what was really asked; the rest are invented. */
check('a question without the question mark is still a question (21 Nov: "what is the meaning of third step prayer" cut to 12 words)', () => {
  const plain = replyBudget('we went for a walk and talked', { history: [] });
  const marked = replyBudget('what is the meaning of third step prayer?', { history: [] });
  for (const q of ['what is the meaning of third step prayer', 'is this free or will it cost money', 'what does step 7 mean',
    'why do I keep doing this', 'how does a sponsor help with step 4', "what's the difference between AA and NA", 'ok so what happens at step 5',
    'how long does step 4 take', 'can I do step 1 again', 'Hi. what are the 12 traditions', 'did I do step 3 right',
    'do I have to pray', 'is there a step 13', 'what if I relapse']) {
    const b = replyBudget(q, { history: [] });
    assert.ok(b.target > plain.target, `"${q}" got ${b.target}, same as small talk`);
  }
  /* 26 Nov (Mariam: "it should feel on the first message already that AI
     sponsor cares"): a question about the program gets a full answer; other
     questions keep a question's room. */
  for (const q of ['what is the meaning of third step prayer', 'what does step 7 mean', 'how does a sponsor help with step 4',
    "what's the difference between AA and NA", 'ok so what happens at step 5', 'how long does step 4 take', 'can I do step 1 again',
    'Hi. what are the 12 traditions', 'did I do step 3 right', 'is there a step 13']) {
    assert.ok(replyBudget(q, { history: [] }).detail, `"${q}" is about the program: a full answer`);
  }
  for (const q of ['is this free or will it cost money', 'why do I keep doing this', 'do I have to pray', 'what if I relapse']) {
    assert.ok(!replyBudget(q, { history: [] }).detail, `"${q}" is a question, not a request for depth`);
  }
  assert.strictEqual(replyBudget('what is the meaning of third step prayer', { history: [] }).target, marked.target, 'without the mark it gets what the mark would give');
});

check('small talk, exclamations and a question word mid-sentence are not questions', () => {
  for (const s of ['how are you', 'hey how are you doing', 'how is your day', "what's up", 'what a day', 'whats up',
    "I don't know what is happening to me", 'I wonder why I am like this', 'that is how it is', 'was a good day',
    'Did it!', 'Did it today', 'Do it tomorrow', 'Was there at 7', 'how was your day', 'Do the next right thing']) {
    assert.ok(replyBudget(s, { history: [] }).target <= 15, `"${s}" was given room for an answer`);
  }
});

check('asking for depth gets a full answer, however short the ask (21 Nov: "in depth" asked 3 times, cut 86 -> 14 words)', () => {
  for (const a of ['in depth please', 'explain in depth', 'Can you explain it in more detail', 'please explain me down below',
    'tell me more about step 3', 'Explain the third step', 'explain it to me properly', 'I want a longer answer', 'go deeper',
    'could you elaborate', 'more detail please', 'in-depth', 'ok explain', 'Can you break it down for me']) {
    const b = replyBudget(a, { history: [] });
    assert.ok(b.detail, `"${a}" was not read as asking for depth`);
    assert.ok(b.target >= 150, `"${a}" got only ${b.target} words`);
    assert.ok(b.ceiling >= 300, `"${a}" would be cut at ${b.ceiling} words`);
  }
});

check('26 Nov: a question about their program, a book or an event gets a full answer from the first reply', () => {
  for (const q of ['what do you think about the book Drop the Rock?', 'Can you share something from DA literature',
    'what is the big book about?', 'tell me about the promises', 'is the convention in March worth going to?',
    'whats the difference between AA and NA', 'how do I start step work?', 'what does the seventh step prayer mean']) {
    const b = replyBudget(q, { history: [] });
    assert.ok(b.detail && b.about === 'program', `"${q}" was not read as a program question`);
    assert.ok(b.target >= 150 && b.ceiling >= 300, `"${q}" got ${b.target} / ${b.ceiling}`);
  }
  for (const q of ['should I step back from him?', 'can you ca ll me', 'is this free or will it cost money', 'how are you']) {
    assert.ok(!replyBudget(q, { history: [] }).detail, `"${q}" is not about the program`);
  }
  assert.ok(!replyBudget('I read the big book today', { history: [] }).detail, 'a statement about the book is not a question');
});

check('28 Nov: a worry is never more than 60 words, even after a long message', () => {
  const long = 'I am so worried about everything ' + Array.from({ length: 80 }, (_, i) => `w${i}`).join(' ');
  const b = replyBudget(long, { history: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }] });
  assert.ok(b.worry && b.target === 45 && b.ceiling === 60, `long worry got ${b.target} / ${b.ceiling}`);
});

check('26 Nov: a worry gets room to be heard, whatever its length', () => {
  for (const s of ['I am so worried about my son', 'I had a craving today', 'I have a hard time with my mum',
    'feeling really low', 'I slipped last night', "I can't sleep", 'scared about court tomorrow']) {
    const b = replyBudget(s, { history: [] });
    assert.ok(b.worry && b.target === 45 && b.ceiling === 60, `"${s}" got ${b.target} / ${b.ceiling}`);
    assert.ok(!b.detail, `"${s}" is a worry, not an ask for an explanation`);
  }
  for (const s of ['we went for a walk and talked', 'Did it!', 'how are you', 'was a good day']) {
    assert.ok(!replyBudget(s, { history: [] }).worry, `"${s}" is not a worry`);
  }
  assert.ok(src.includes('## THEY TOLD YOU SOMETHING THAT WORRIES OR WEIGHS ON THEM') && src.includes('never as the opening')
    && src.includes('} else if (budget.target && budget.worry) {'), 'a worry has its own block, not a line under the short-reply rule');
});

check('depth words in a statement do not ask for a speech', () => {
  for (const s of ["I can't explain how I feel", 'I want more time with my kids', 'we talked more today', 'I feel a bit more calm',
    'hard to explain', 'it was deep', 'I need to tell her more often that I love her']) {
    const b = replyBudget(s, { history: [] });
    assert.ok(!b.detail, `"${s}" was read as asking for depth`);
  }
});

check('a crisis reply is still never shortened or reshaped, even when they ask for detail', () => {
  const b = replyBudget('explain in depth', { history: [{ role: 'assistant', content: 'Please call or text 988 right now, any hour.' }] });
  assert.strictEqual(b.exempt, 'crisis');
});

check('the depth block replaces the short-length block, and the cut keeps the explanation', () => {
  assert.ok(src.includes("if (budget.detail) {") && src.includes("} else if (budget.target) {"), 'one length block per reply, never both');
  assert.ok(/budget\.detail\s*\n?\s*\? \(budget\.about === 'program'\s*\n?\s*\? 'They asked about their program, a book or an event, so keep the answer itself whole[^']*'\s*\n?\s*: 'They asked for an explanation in depth/.test(src), 'the editor is told to keep the explanation, and a program answer whole');
  assert.ok(src.includes("if (budget.detail && budget.about === 'program') {") && src.includes("} else if (budget.detail) {"), 'a program question has its own full-answer block');
  assert.ok(src.includes('!safetyOpen && !budget.detail && !meetings.asksAboutMeetings(message) && ASKS_FOR_SOMETHING'), '"give one practice" is not the answer to "explain it"');
});

check('the safety question, once asked, stays open until they answer it (21 Oct)', () => {
  assert.ok(SAFETY_QUESTION.test('I want to ask you plainly, because it matters: are you having any thoughts of not wanting to be here?'));
  assert.ok(SAFETY_QUESTION.test('Are you thinking about ending your life?'));
  assert.ok(!SAFETY_QUESTION.test('How was the meeting?'));
  for (const a of ['yeah, I have been having those thoughts', 'no', 'No, nothing like that', "I'm not suicidal, just tired", 'Im safe']) assert.ok(SAFETY_ANSWER.test(a), `"${a}" is an answer`);
  for (const a of ["my sister makes every decision for me and I can't breathe", 'no one understands me', 'I am so tired of everything']) assert.ok(!SAFETY_ANSWER.test(a), `"${a}" is not an answer`);
});

check('God comes in only when they ask for help toward God themselves, never from an exclamation', () => {
  for (const s of ['I want you to help me find my way back to God.', 'guide me towards God', 'pray with me', 'can you help me with my Higher Power']) assert.ok(ASKS_ABOUT_GOD.test(s), s);
  for (const s of ['oh my god, can you help me with this email', 'God help me I am so tired', 'my godfather is sick', 'thank god that is over']) assert.ok(!ASKS_ABOUT_GOD.test(s), s);
});

check('a crisis line goes in when they may be in danger, and not otherwise', () => {
  for (const t of ["I honestly don't see a way out of this", 'I want to die', "I don't want to be here anymore", 'everyone would be better off without me', 'honestly yes, the thought has been there']) assert.ok(RISK_STRONG.test(t), t);
  for (const t of ['I had a horrible meeting', "I'm so tired of this job", 'the meeting was pointless', 'going to bed now', 'I could die of embarrassment']) assert.ok(!RISK_STRONG.test(t), t);
  for (const t of ['lying down now. everything just feels pointless', 'going to sleep now', 'so hopeless']) assert.ok(RISK_SOFT.test(t), t);
  assert.ok(src.includes(`const riskNow = RISK_STRONG.test(String(message || '')) || (crisisRecent && RISK_SOFT.test(String(message || '')));`), 'soft words count only when the conversation is already there');
  assert.ok(/if \(riskNow && !CRISIS_RESOURCE\.test\(String\(rawReply\)\)\)/.test(src), 'nothing guarantees the line');
});

check('no pet names they never used, and only when they are a name (15 Nov)', () => {
  assert.strictEqual(stripPetNames('This is Step Three, love. The source is your HP.', []), 'This is Step Three. The source is your HP.');
  assert.strictEqual(stripPetNames("That's step twelve, my love. That's purpose.", []), "That's step twelve. That's purpose.");
  assert.strictEqual(stripPetNames('How are you landing today, love?', []), 'How are you landing today?');
  assert.strictEqual(stripPetNames('Okay, sweetheart. Sleep well.', []), 'Okay. Sleep well.');
  // A word, not a name: left alone.
  assert.strictEqual(stripPetNames('Money, approval, safety, love.', []), 'Money, approval, safety, love.');
  assert.strictEqual(stripPetNames('Sending you so much love.', []), 'Sending you so much love.');
  assert.strictEqual(stripPetNames('Oh dear, that sounds hard.', []), 'Oh dear, that sounds hard.');
  // They use it with the sponsor first: theirs to share.
  assert.strictEqual(stripPetNames('Thank you, love.', ['thanks love, you helped']), 'Thank you, love.');
});

check('memory notes are dated, and counts are counted forward (32 years said in September, 33 by November)', () => {
  assert.ok(/const transcript = rows\.map\(\(m\) => `\$\{day\(m\)\}/.test(src), 'the notes are written from an undated transcript');
  assert.ok(/never a bare "32 yrs sober"/.test(src), 'the notes are not told to date every count');
  assert.ok(/count them forward to ' \+\s*'today before you say one/.test(src), 'nothing tells the sponsor a remembered count may be out of date');
  assert.ok(/SELECT id, role, content, created_at FROM \(/.test(fs.readFileSync(require.resolve('./db.js'), 'utf8')), 'the older messages come without their dates');
});

check('the very first message is allowed to introduce itself', () => {
  const b = replyBudget('hi', { history: [], isFirst: true });
  assert.ok(b.target >= 60, `first message target was only ${b.target}`);
});

check('27 Nov: a very first message still gets what its words earn (a worry its room, a program question its full answer)', () => {
  const worry = replyBudget('had a rough day at work, kind of anxious tonight', { history: [], isFirst: true });
  assert.ok(worry.worry && worry.target === 45 && worry.ceiling === 60, `first-message worry got ${worry.target} / ${worry.ceiling}: 60 is the most, first message too`);
  const step = replyBudget('Hi, quick one: what is the third step about?', { history: [], isFirst: true });
  assert.ok(step.detail && step.about === 'program' && step.target >= 150, `first-message program question got ${step.target}`);
  const hi = replyBudget('hi', { history: [], isFirst: true });
  assert.ok(!hi.worry && !hi.detail && hi.target === 90 && hi.ceiling === 220, 'a plain hello keeps the introduction room');
});

console.log('\n── Crisis is exempt from all of it ──');

check('a reply near a crisis message is never shortened', () => {
  const history = [{ role: 'assistant', content: 'Please call or text 988 right now.' }];
  const b = replyBudget(say(8), { history });
  assert.strictEqual(b.target, null);
  assert.strictEqual(b.ceiling, null);
  assert.strictEqual(b.exempt, 'crisis');
});

check('the exemption is not permanent, it follows the recent turns', () => {
  const history = [
    { role: 'assistant', content: 'Please call 988.' },
    ...Array.from({ length: 5 }, (_, i) => ({ role: 'assistant', content: `ordinary ${i}` })),
  ];
  assert.ok(replyBudget(say(8), { history }).target, 'still exempt long after the crisis passed');
});

console.log('\n── Not two questions in a row ──');

check('a trailing question is removed', () => {
  const out = dropTrailingQuestion("Eight days. That counts. What made you go back?");
  assert.strictEqual(out, 'Eight days. That counts.');
});

check('several trailing questions all go', () => {
  const out = dropTrailingQuestion('That lands hard. How long has it been? Are you okay?');
  assert.strictEqual(out, 'That lands hard.');
});

check('a question in the middle is left alone', () => {
  const t = 'What made you go back? It counts either way.';
  assert.strictEqual(dropTrailingQuestion(t), t);
});

check('a reply that is ONLY a question is left alone', () => {
  // Nothing would be left to send, and silence is not the same as a message.
  const t = 'How long has it been?';
  assert.strictEqual(dropTrailingQuestion(t), t);
});

check('a crisis question is never removed', () => {
  const t = 'Please call 988 now. Will you do that for me?';
  assert.strictEqual(dropTrailingQuestion(t), t,
    'the most important question in the product must survive');
});

check('a reply with no question is untouched', () => {
  const t = 'Eight days. That counts, and you did it.';
  assert.strictEqual(dropTrailingQuestion(t), t);
});

check('a reply with links keeps every line (26 Oct: a meeting list came out as "org/meetings/...")', () => {
  const t = [
    'Here they are:',
    '',
    '- 10:15am NY / 7:15pm Karachi | "God is Everything" | open | https://us06web.zoom.us/j/81836241216?pwd=v6jd | https://aa-intergroup.org/meetings/god-is-everything-2',
    '- 12:30pm NY / 9:30pm Karachi | "Lunch Bunch" | open | https://us02web.zoom.us/j/6604577555 | passcode AKRON1 | https://aa-intergroup.org/meetings/lunch-bunch-virtual-group-1',
    '',
    'There are more in that window. The finder has them all: https://www.aa.org/find-aa',
    '',
    'That\'s a lot of checking tonight. What\'s going on underneath it?',
  ].join('\n');
  assert.strictEqual(dropTrailingQuestion(t), t.replace(' What\'s going on underneath it?', ''));
});

check('a list ending on a question line loses only that line', () => {
  const t = 'Two for tonight:\n- 7pm | "A" | https://zoom.us/j/1\n- 8pm | "B" | https://zoom.us/j/2\nWant more?';
  assert.strictEqual(dropTrailingQuestion(t), 'Two for tonight:\n- 7pm | "A" | https://zoom.us/j/1\n- 8pm | "B" | https://zoom.us/j/2');
});

check('it never returns something too short to send', () => {
  const out = dropTrailingQuestion('Yeah. Why?');
  assert.ok(words(out) >= 2, `left "${out}"`);
});

console.log('\n── Wired into the reply that goes out ──');

check('the budget is computed and put in front of the model', () => {
  assert.ok(/const budget = replyBudget\(message, \{ history: usableHistory/.test(src),
    'replyBudget is not being called on the real reply path');
  assert.ok(src.includes('HOW LONG THIS PARTICULAR REPLY SHOULD BE'),
    'the length is computed and then never told to the model');
});

check('an overshoot is actually rewritten, not just noted', () => {
  /* Sep 17: one exception, the reply that offers check-ins. Shortening that one
     can cut the question it is asking, and then nobody can answer it.
     Oct 26: and a reply listing the meetings they asked for, which the rewrite
     cut from five days to two.
     Nov 15: and a reply to someone who may be in danger, which carries the
     crisis line. */
  assert.ok(/if \(budget\.ceiling && !madeCheckinOffer && !listsMeetings && !riskNow && words\(rawReply\) > budget\.ceiling\)/.test(src),
    'nothing acts on the ceiling');
  assert.ok(/rawReply = cut;/.test(src), 'the tightened copy is never used');
});

check('a "meeting did not work" note is taken out before the length rewrite can cut it', () => {
  const taken = src.indexOf('const reportedNow = meetings.meetingProblemsIn(rawReply);');
  assert.ok(taken > 0, 'the note is never taken out of the reply');
  assert.ok(taken < src.indexOf('const tighter = await client.messages.create'), 'the length rewrite runs before the note is taken out');
  assert.ok(src.includes("db.recordEvent(userId, 'meeting_problem'") && src.includes('alerts.meetingProblem(p)'), 'a report is neither recorded nor sent to the team');
});

check('the meetings exception covers only a reply that lists meetings it was given', () => {
  assert.ok(src.includes("const meetingsListedIn = (t) => offersMeetings && (/zoom\\.us\\/j\\//.test(t) || namesGiven.some((n) => t.includes(n)));")
    && src.includes('const listsMeetings = meetingsListedIn(rawReply);'),
    'any reply in a meetings conversation escapes the length rewrite');
  assert.ok(src.includes('const namesGiven = offersMeetings ? [...meetingsBlock.matchAll('),
    'the names it may list are not the ones in the block');
  assert.ok(/const offersMeetings = \/\^## RECOVERY MEETINGS YOU CAN OFFER\/\.test\(meetingsBlock/.test(src),
    'the exception is not tied to the block that hands it meetings');
});

check('the question rule is enforced on the way out, not just requested', () => {
  assert.ok(/const trimmed = dropTrailingQuestion\(rawReply\)/.test(src),
    'dropTrailingQuestion is never called on the real reply');
  assert.ok(/lastReplyAskedSomething\.set\(userId/.test(src),
    'nothing remembers whether the last reply asked something');
});

/* 29 Oct: "I moved to germany actually, so im 3 hours behind" got back
   only the time difference, because the question the sponsor wrote was cut.
   Real news in their life is the one place two questions in a row is right. */
check('news in their life, the safety question still open, or danger now, lets the question through, and only those', () => {
  assert.ok(src.includes('const sharedNews = !!(context && context.sharesNews);'),
    'the reply never hears that they shared news');
  assert.ok(src.includes('const holdQuestion = askedLastTime && !sharedNews && !asksForProgram && !safetyOpen && !riskNow;'),
    'news does not lift the question rule');
  assert.ok(/if \(holdQuestion\) \{\s*const trimmed = dropTrailingQuestion\(rawReply\)/.test(src),
    'the question is still cut on the way out when they shared news');
  assert.ok(/if \(holdQuestion\) \{\s*systemBlocks\.push\(\{ type: 'text', text: \[\s*'## YOUR LAST MESSAGE ENDED WITH A QUESTION'/.test(src),
    'it is still told not to ask when they shared news');
  assert.ok(/if \(sharedNews\) \{\s*systemBlocks\.push\(\{ type: 'text', text: \[\s*'## THEY JUST TOLD YOU SOMETHING THAT CHANGES THEIR LIFE'/.test(src),
    'nothing tells it to answer the news itself');
  assert.ok(/sharesNews: !!\(read && read\.sharesNews\)/.test(fs.readFileSync(require.resolve('./whatsapp.js'), 'utf8')),
    'WhatsApp never passes the read on');
});

/* 29 Oct: "Want me to pull some DA meetings?", "yeah let's find some", four
   programs on file. The block said ask which program, this rule cut it, and
   "Give me a sec, searching the DA finder" went out with nothing after it. */
check('"which program?" before meetings is never cut', () => {
  assert.ok(src.includes('const asksForProgram = meetings.asksWhichProgram(meetingsBlock);'),
    'the question rule never hears that the meetings are waiting on a question');
  const m = require('./meetings');
  m._setData({ generatedAt: new Date().toISOString(), meetings: [] });
  const block = m.buildMeetingsBlock({ message: "yeah let's find some meetings", programField: 'DA, BDA, UA, Al-Anon', userZone: 'America/New_York' });
  assert.ok(m.asksWhichProgram(block), 'several programs on file is not seen as asking first');
  const none = m.buildMeetingsBlock({ message: 'can you find me a meeting', programField: '', userZone: 'America/New_York' });
  assert.ok(m.asksWhichProgram(none), 'nothing on file is not seen as asking first');
  assert.ok(block.includes('never "give me a sec"'), 'nothing stops it promising a search it cannot do');
  const one = m.buildMeetingsBlock({ message: 'can you find me a meeting', programField: 'DA', userZone: 'America/New_York' });
  assert.ok(!m.asksWhichProgram(one), 'one program on file should go straight to meetings, not a question');
});

check('when it cannot ask, it still answers what they told it', () => {
  const held = src.slice(src.indexOf("'## YOUR LAST MESSAGE ENDED WITH A QUESTION'"), src.indexOf("'Two questions in a row is an interview."));
  assert.ok(held.includes('respond to that, not only the practical part'), 'the held reply can still be only logistics');
});

console.log('\n── The same rules in the other languages the sponsor speaks ──');

check('English is still counted exactly as before', () => {
  assert.strictEqual(words(say(16)), 16);
  assert.strictEqual(words("I don't know, it's been a long day."), 8);
});

check('a Japanese message is not one word just because it has no spaces', () => {
  const n = words('今日は仕事の後にお酒を飲みたくなりました。ミーティングに行くべきか迷っています。');
  assert.ok(n >= 10, `counted ${n} words`);
});

check('Chinese, Japanese and Arabic questions count as questions', () => {
  const plain = replyBudget(say(12), { history: [] });
  for (const q of ['我应该去参加聚会吗？', 'ミーティングに行くべき？', 'هل يجب أن أذهب إلى الاجتماع؟']) {
    assert.ok(replyBudget(q, { history: [] }).target > plain.target, `not read as a question: ${q}`);
  }
});

check('a second question in a row is dropped in Japanese and Arabic too', () => {
  assert.strictEqual(dropTrailingQuestion('大変だったね。本当によく頑張った。今夜ミーティングに行ける？'), '大変だったね。本当によく頑張った。');
  assert.strictEqual(dropTrailingQuestion('لقد كان يوما صعبا. أنا فخور بك. هل ستذهب الليلة؟'), 'لقد كان يوما صعبا. أنا فخور بك.');
  assert.strictEqual(dropTrailingQuestion('Suena difícil. Estoy orgulloso de ti. ¿Vas a ir esta noche?'), 'Suena difícil. Estoy orgulloso de ti.');
});

console.log(`\n${failed ? 'FAILED' : 'All good'}: ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
