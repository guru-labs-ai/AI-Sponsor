/* Guards the meetings the sponsor hands out. Run: node test-meetings.js

   Offline. The meeting list is replaced with a fixed one, and the clock is
   passed in, so every answer here is exact.

   What going wrong would look like, each one landing on somebody who has just
   worked up the nerve to go to a meeting:
   1. A time converted wrongly, so they arrive an hour late, especially in the
      week the UK and US change their clocks on different days.
   2. A meeting from a list nobody has refreshed in months.
   3. Meeting data pushed into a conversation about meeting a friend.
   4. A program we hold no data for getting somebody else's meetings.          */
const path = require('path');
const meetings = require(path.resolve(__dirname, 'meetings.js'));
const refresh = require(path.resolve(__dirname, 'meetings-refresh.js'));

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`}`);
  ok ? pass++ : fail++;
}
const group = (t) => console.log(`\n— ${t}`);

const at = (iso) => Date.parse(iso);
const NY_TUESDAY = {
  id: 'da-1', program: 'DA', name: 'Tuesday Visions', days: [2], start: '19:30', end: '20:30',
  zone: 'America/New_York', link: 'https://us02web.zoom.us/j/12345678901', passcode: '512788', access: 'closed',
};
const LONDON_MONDAY = {
  id: 'da-2', program: 'BDA', name: 'Prosperity and Serenity', days: [1], start: '09:15', end: '10:30',
  zone: 'Europe/London', link: 'https://zoom.us/j/952138930?pwd=abc', passcode: null, access: 'open',
};
const WA_DAILY = {
  id: 'wa-1', program: 'WA', name: 'Underscheduling', days: [0, 1, 2, 3, 4, 5, 6], start: '18:00', end: '19:00',
  zone: 'Europe/London', link: 'https://zoom.us/j/98765432100?pwd=xyz', passcode: null, access: 'open',
};
const fresh = (generatedAt) => ({ generatedAt, meetings: [NY_TUESDAY, LONDON_MONDAY, WA_DAILY] });

group('which programs we cover, from what registration stores');
check('codes',                meetings.programsOf('DA, BDA, UA, ACA, WA, Al-Anon'), ['DA', 'BDA', 'WA', 'UA', 'ACA', 'Al-Anon']);
check('long names',           meetings.programsOf('Debtors Anonymous, Workaholics Anonymous'), ['DA', 'WA']);
check('AA, NA and Al-Anon',   meetings.programsOf('AA, NA, Al-Anon'), ['Al-Anon', 'AA', 'NA']);
check('nothing we hold',      meetings.programsOf('GA, S Anon, Chronic Pain Anon'), []);
check('OA and SLAA are searchable', meetings.programsOf('OA, SLAA'), ['OA', 'SLAA']);
check('"slaa meeting" and "an OA meeting"', [meetings.programsIn('any slaa meetings?'), meetings.programsIn('find me an OA meeting')], [['SLAA'], ['OA']]);
check('UA is not DA',         meetings.programsOf('UA'), ['UA']);
check('ACA by its long name', meetings.programsOf('Adult Children of Alcoholics'), ['ACA']);

group('only when they are talking about meetings');
check('asks for a meeting',   meetings.asksAboutMeetings('Can you find me a meeting tonight?'), true);
check('zoom',                 meetings.asksAboutMeetings('is there a zoom I can join'), true);
check('no mention',           meetings.asksAboutMeetings('I had a hard day at work'), false);

group('converting times, across clock changes');
// 2026: UK clocks go back Sun 25 Oct, US clocks Sun 1 Nov. In between, New
// York is four hours behind London instead of five.
check('NY 19:30 in October is 23:30 UTC',
  meetings.instantFor('America/New_York', 2026, 9, 20, 19, 30), at('2026-10-20T23:30:00Z'));
check('NY 19:30 after US change is 00:30 UTC next day',
  meetings.instantFor('America/New_York', 2026, 10, 3, 19, 30), at('2026-11-04T00:30:00Z'));
check('London 09:15 in summer time is 08:15 UTC',
  meetings.instantFor('Europe/London', 2026, 9, 19, 9, 15), at('2026-10-19T08:15:00Z'));
check('London 09:15 after UK change is 09:15 UTC',
  meetings.instantFor('Europe/London', 2026, 9, 26, 9, 15), at('2026-10-26T09:15:00Z'));

group('the next meeting, said in their own time');
const tueNoonUtc = at('2026-10-20T12:00:00Z');
const next = meetings.nextStart(NY_TUESDAY, tueNoonUtc);
check('NY Tuesday meeting is tonight', next, at('2026-10-20T23:30:00Z'));
check('a Londoner hears it as half past midnight tomorrow',
  meetings.describeWhen(next, 'Europe/London', tueNoonUtc), 'tomorrow, Wednesday 21 October, at 12:30am');
check('a New Yorker hears it as tonight',
  meetings.describeWhen(next, 'America/New_York', tueNoonUtc), 'today, Tuesday 20 October, at 7:30pm');
check('the gap week: London hears 11:30pm once the UK has changed',
  meetings.describeWhen(meetings.nextStart(NY_TUESDAY, at('2026-10-27T12:00:00Z')), 'Europe/London', at('2026-10-27T12:00:00Z')),
  'today, Tuesday 27 October, at 11:30pm');
check('just started still counts',
  meetings.nextStart(NY_TUESDAY, at('2026-10-20T23:35:00Z')), at('2026-10-20T23:30:00Z'));
check('long started moves to next week',
  meetings.nextStart(NY_TUESDAY, at('2026-10-20T23:45:00Z')), at('2026-10-27T23:30:00Z'));

group('the block the sponsor sees');
meetings._setData(fresh('2026-10-20T08:00:00Z'));
const block = meetings.buildMeetingsBlock({
  message: 'can you find me a DA or BDA meeting', programField: 'DA, BDA, UA', userZone: 'Europe/London', now: tueNoonUtc,
});
check('a meeting at 12:30am their time is not offered', block.includes('Tuesday Visions'), false);
const nyBlock = meetings.buildMeetingsBlock({
  message: 'can you find me a DA meeting', programField: 'DA', userZone: 'America/New_York', now: tueNoonUtc,
});
check('a New Yorker gets it tonight, exact link and passcode',
  nyBlock.includes('- today, Tuesday 20 October, at 7:30pm (in 11 hours 30 minutes) | "Tuesday Visions" | listed as Tuesday 20 October, 7:30pm America/New_York time (UTC-4) | closed | https://us02web.zoom.us/j/12345678901 | passcode 512788'), true);
check('has the BDA meeting, next Monday',
  block.includes('- Monday 26 October at 9:15am | "Prosperity and Serenity" | listed as Monday 26 October, 9:15am Europe/London time (UTC+0) | open | https://zoom.us/j/952138930?pwd=abc'), true);
check('no WA meetings for someone not in WA', block.includes('Underscheduling'), false);
check('says when it was checked', block.includes('official listing on 20 October'), true);
check('tells it never to invent', block.includes('never offer one that is not on this list'), true);

check('nothing when they are not asking',
  meetings.buildMeetingsBlock({ message: 'I feel low today', programField: 'DA', userZone: 'Europe/London', now: tueNoonUtc }), '');
const uncovered = meetings.buildMeetingsBlock({ message: 'any GA meetings today?', programField: 'DA', userZone: 'Europe/London', now: tueNoonUtc });
check('a program we hold no meetings for: leads with its official finder, names no meeting',
  [uncovered.includes('https://gamblersanonymous.org/find-a-meeting/'), uncovered.includes('Do not open with what you cannot do'), uncovered.includes('Tuesday Visions')], [true, true, false]);
const cocaine = meetings.buildMeetingsBlock({ message: 'any CA meetings tonight?', programField: 'Cocaine Anonymous', userZone: 'America/New_York', now: tueNoonUtc });
check('Cocaine Anonymous: leads with ca.org/meetings, names no meeting (19 Dec)',
  [cocaine.includes('https://ca.org/meetings/'), cocaine.includes('Tuesday Visions')], [true, false]);
check('Cocaine Anonymous typed under Other is recognised', [meetings.OTHERS.CA.match.test('Cocaine Anonymous'), meetings.OTHERS.CA.match.test('CA'), meetings.programsOf('Cocaine Anonymous')], [true, true, []]);
check('"CA" as California is not Cocaine Anonymous', [meetings.othersIn('I live in CA now'), meetings.othersIn('any C.A. meetings near me?')], [[], ['CA']]);
const coda = meetings.buildMeetingsBlock({ message: 'CoDA meetings?', programField: '', userZone: 'Europe/London', now: tueNoonUtc });
check('a program with no checked finder link: no link is made up', [coda.includes('never make up a link'), /coda\.org/i.test(coda)], [true, false]);
const oneOnFile = meetings.buildMeetingsBlock({ message: 'can you look for the meetings of today', programField: 'NA', userZone: 'Asia/Tbilisi', now: tueNoonUtc });
check('one program on file, none named: straight to that program, no question (Mariam\'s rule, 21 Oct)',
  [/ask (which|what) program/.test(oneOnFile), oneOnFile.includes('Narcotics Anonymous'), oneOnFile.includes('https://www.na.org/meetingsearch/')], [false, true, true]);
const nothingOnFile = meetings.buildMeetingsBlock({ message: 'can you look for the meetings of today', programField: '', userZone: 'Asia/Tbilisi', now: tueNoonUtc });
check('nothing on file (Mariam, Matt): asks what programs they are looking for today, and that it will search',
  [nothingOnFile.includes('"What programs are you looking for today? I\'ll search for you."'), nothingOnFile.includes('Never say you cannot look up meetings'), /zoom\.us/.test(nothingOnFile)], [true, true, false]);
check('says it has no in-person list', block.includes('These are online meetings only'), true);

const daily = meetings.buildMeetingsBlock({ message: 'WA meetings?', programField: 'WA', userZone: 'Europe/London', now: tueNoonUtc });
check('a daily meeting is listed once a day, today and tomorrow',
  (daily.match(/"Underscheduling"/g) || []).length, 2);
const dailyWeek = meetings.buildMeetingsBlock({ message: 'WA meetings this week?', programField: 'WA', userZone: 'Europe/London', now: tueNoonUtc });
check('"this week": every day of the coming week (23 Oct: "my list only runs through tomorrow")',
  (dailyWeek.match(/"Underscheduling"/g) || []).length, 8);
check('and today\'s is first, with how soon it is', daily.includes('- today, Tuesday 20 October, at 6pm (in 5 hours) | "Underscheduling"'), true);

const unplaced = meetings.buildMeetingsBlock({ message: 'WA meeting?', programField: 'WA', userZone: null, now: tueNoonUtc });
check('no zone: time stays in the meeting\'s own zone, labelled',
  [unplaced.includes('- Tuesday 20 October at 6pm Europe/London time (in 5 hours) | "Underscheduling"'), /^- (today|tomorrow)/m.test(unplaced)], [true, false]);

group('a list nobody refreshed is never shown');
meetings._setData(fresh('2026-09-01T08:00:00Z'));
const stale = meetings.buildMeetingsBlock({ message: 'a DA meeting please', programField: 'DA', userZone: 'Europe/London', now: tueNoonUtc });
check('stale list: no meeting names', stale.includes('Tuesday Visions'), false);
check('stale list: points at the official finder', stale.includes('https://debtorsanonymous.org/meeting-info/'), true);
meetings._setData({ generatedAt: 'nonsense', meetings: [NY_TUESDAY] });
check('unreadable date counts as stale',
  meetings.buildMeetingsBlock({ message: 'DA meeting', programField: 'DA', userZone: null, now: tueNoonUtc }).includes('Tuesday Visions'), false);

group('the refresh rules, on real listing text');
const page = (video, extra = '') => `<p>Copy this link</p> | Tuesday Visions | Closed D.A. meeting #120 | Meeting focus: | Steps | Primary language: | English | ${video} ${extra} | Information last updated January 02 2026 | Print page`;
const goodVideo = 'Video venue | Tuesday | 07:30 pm to 08:30 pm | (local time) | Video platform: | ZOOM | Link (click to connect): | https://us06web.zoom.us/j/81647734312 | Meeting ID: | 816 4773 4312 | Password: | 512788 |';
const now = at('2026-10-20T12:00:00Z');
const good = refresh.parseDaDetail(page(goodVideo));
check('a complete listing is kept', refresh.daProblem(good, now), null);
check('its time is read as 24h', [good.start, good.end], ['19:30', '20:30']);
check('http and a doubled slash are normalised',
  refresh.parseDaDetail(page(goodVideo.replace('https://us06web.zoom.us/j/', 'http://us06web.zoom.us//j/'))).link, 'https://us06web.zoom.us/j/81647734312');
check('id only: link built from the listed id',
  refresh.parseDaDetail(page(goodVideo.replace('https://us06web.zoom.us/j/81647734312 |', ''))).link, 'https://zoom.us/j/81647734312');
// Since 30 Oct (Mariam): kept, and said to have no passcode listed.
const noPass = refresh.parseDaDetail(page(goodVideo.replace('| Password: | 512788 |', '|')));
check('no passcode anywhere is kept now', [refresh.daProblem(noPass, now), noPass.passcode], [null, null]);
check('"Password: #" means none is listed',
  refresh.parseDaDetail(page(goodVideo.replace('| Password: | 512788 |', '| Password: | # |'))).passcode, null);
check('"EMAIL someone@gmail.com FOR THE PASSWORD" is left out (the dots used to hide it)',
  refresh.daProblem(refresh.parseDaDetail(page(goodVideo.replace('| Password: | 512788 |', '|'), 'THIS IS A SAFE SPACE. EMAIL dao.group@gmail.com FOR THE PASSWORD. PLEASE JOIN US!')), now),
  'listing says to ask someone for the link or password');
check('a Zoom register link is left out',
  refresh.daProblem(refresh.parseDaDetail(page('Video venue | Saturday | 09:00 am to 10:15 am | (local time) | Video platform: | ZOOM | Link (click to connect): | https://zoom.us/meeting/register/tJ0kcemsrjw | Meeting ID: | Email for information: | x@y.org |')), now),
  'link asks them to register first');
check('no link and no id is left out',
  refresh.daProblem(refresh.parseDaDetail(page('Video venue | Sunday | 09:30 am to 10:30 am | (local time) | Video platform: | ZOOM | Link (click to connect): | Meeting ID: |')), now),
  'no direct link and no phone number');
const phoneOnly = 'Telephone venue | Telephone originates in New York | Saturday | (10:30 am to 11:30 am local time) | Eastern Time (US/CAN) timezone | Click for a timezone converter | Dialup number: | (+1) 605-468-8726 | Access code: | 1760444# |';
const ph = refresh.parseDaDetail(page(phoneOnly));
check('a phone meeting is kept, with its number and code',
  [refresh.daProblem(ph, now), ph.phone, ph.days, ph.start, ph.end, ph.link],
  [null, { number: '+1 605-468-8726', code: '1760444#' }, [6], '10:30', '11:30', null]);
check('with video and phone both, video is the way in',
  refresh.parseDaDetail(page(`${goodVideo} ${phoneOnly}`)).phone, null);
const fcc = refresh.parseDaDetail(page('Video venue | Friday | 12:00 pm to 01:00 pm | (local time) | Video platform: | FREECONF | Link (click to connect): | https://join.freeconferencecall.com/group1240 | Meeting ID: | group1240 | Password: | # |'));
check('another platform with a direct link is kept, named',
  [refresh.daProblem(fcc, now), fcc.platform, fcc.link], [null, 'FreeConferenceCall', 'https://join.freeconferencecall.com/group1240']);
check('"email for the password" is left out',
  refresh.daProblem(refresh.parseDaDetail(page(goodVideo, 'Please email us to receive the password.')), now), 'listing says to ask someone for the link or password');
check('monthly is left out',
  refresh.daProblem(refresh.parseDaDetail(page(goodVideo, 'Meets the first Tuesday of the month.')), now), 'not weekly');
check('a rotating weekly format is kept',
  refresh.daProblem(refresh.parseDaDetail(page(goodVideo, 'Week 1: Steps. Week 2: Tools.')), now), null);
check('an old listing is left out',
  refresh.daProblem(refresh.parseDaDetail(page(goodVideo).replace('January 02 2026', 'March 10 2024')), now), 'listing last updated 2024-03-10');
check('another language is left out',
  refresh.daProblem(refresh.parseDaDetail(page(goodVideo).replace('English', 'Spanish')), now), 'language is Spanish');
check('"Password: email us" is left out',
  refresh.daProblem(refresh.parseDaDetail(page(goodVideo.replace('| Password: | 512788 |', '| Password: email us at group@example.com |'))), now) !== null, true);

group('one directory failing does not take the others down');
const fresh2 = (p, n) => Array.from({ length: n }, (_, i) => ({ id: `${p}-${i}`, program: p }));
const prev = { generatedAt: '2026-10-10T05:00:00Z', meetings: [...fresh2('ACA', 3), ...fresh2('DA', 2)] };
const ran = refresh.assemble([
  { programs: ['DA', 'BDA'], found: [...fresh2('DA', 60), ...fresh2('BDA', 20)] },
  { programs: ['ACA'], error: 'HTTP 503' },
  { programs: ['WA'], found: fresh2('WA', 2) },
], prev, new Date('2026-10-21T05:00:00Z'));
check('DA refreshed, checked now', ran.checked.DA, '2026-10-21T05:00:00.000Z');
check('ACA kept its last meetings', ran.meetings.filter((m) => m.program === 'ACA').length, 3);
check('ACA keeps its OLD check date, so the 21-day guard still applies', ran.checked.ACA, '2026-10-10T05:00:00Z');
check('a thin WA answer is not believed, and there is nothing to fall back on', ran.checked.WA, undefined);
check('each problem is reported', ran.problems.length, 2);

group('the block, per program and with who a meeting is for');
const AA_WOMEN = {
  id: 'aa-1', program: 'AA', name: 'Women on the Way', days: [2], start: '18:00', zone: 'Europe/London',
  link: 'https://zoom.us/j/11122233344?pwd=x', passcode: null, access: 'closed', who: 'women',
};
const UA_UNKNOWN = {
  id: 'ua-1', program: 'UA', name: 'Prosperity Tuesday', days: [2], start: '19:00', zone: 'Europe/London',
  link: 'https://zoom.us/j/55566677788?pwd=y', passcode: null, access: null, who: null,
};
meetings._setData({
  generatedAt: '2026-10-20T08:00:00Z',
  checked: { AA: '2026-10-20T08:00:00Z', UA: '2026-10-20T08:00:00Z', WA: '2026-09-01T08:00:00Z' },
  meetings: [AA_WOMEN, UA_UNKNOWN, WA_DAILY],
});
const mixed = meetings.buildMeetingsBlock({ message: 'any AA, UA or WA meetings tonight?', programField: 'AA, UA, WA', userZone: 'Europe/London', now: tueNoonUtc });
const several = meetings.buildMeetingsBlock({ message: 'any meetings tonight?', programField: 'AA, UA, WA', userZone: 'Europe/London', now: tueNoonUtc });
check('in several programs and none named: it asks which one first',
  [several.includes('ask which program'), several.includes('Women on the Way')], [true, false]);
const single = meetings.buildMeetingsBlock({ message: 'any meetings tonight?', programField: 'AA', userZone: 'Europe/London', now: tueNoonUtc });
check('in one program and none named: straight to its meetings',
  [single.includes('ask which program'), single.includes('"Women on the Way"')], [false, true]);
check('in several programs it asks "Which program, or programs"', several.includes('"Which program, or programs, are you looking for?"'), true);
check('naming it brings the meetings straight away',
  meetings.buildMeetingsBlock({ message: 'any AA meetings tonight?', programField: 'AA', userZone: 'Europe/London', now: tueNoonUtc }).includes('"Women on the Way"'), true);
check('a women-only meeting says so', mixed.includes('| "Women on the Way" | listed as Tuesday 20 October, 6pm Europe/London time (UTC+1) | closed | women only | https://zoom.us/j/11122233344?pwd=x'), true);
check('unknown open/closed is said, not left for the sponsor to guess', mixed.includes('| "Prosperity Tuesday" | listed as Tuesday 20 October, 7pm Europe/London time (UTC+1) | open or closed not stated on its listing | https://zoom.us/j/55566677788?pwd=y'), true);
check('it is told who a gendered meeting is for', mixed.includes('only for people of that gender'), true);
check('a program whose own list is stale is not offered', mixed.includes('Underscheduling'), false);
check('and leads with its finder instead',
  [mixed.includes('For Workaholics Anonymous, do not name any specific meeting'), mixed.includes('Lead with the official finder as the answer itself, warmly: https://workaholics-anonymous.org/meetings/')], [true, true]);

group('no program on file (people who started on WhatsApp, Matt\'s test on 21 Oct)');
check('"an AA meeting"', meetings.programsIn('Can you find me an AA meeting tonight?'), ['AA']);
check('lower case right before "meeting"', meetings.programsIn('any aa meetings near me'), ['AA']);
check('Al-Anon spelled loosely', meetings.programsIn('is there an alanon group'), ['Al-Anon']);
check('Debtors Anonymous is not Business Debtors', meetings.programsIn('Debtors Anonymous please'), ['DA']);
check('Business Debtors Anonymous', meetings.programsIn('business debtors anonymous meeting'), ['BDA']);
check('ordinary words never match', meetings.programsIn('the data was bad, wa wa, aaah, a meeting at work'), []);
meetings._setData({ generatedAt: '2026-10-20T08:00:00Z', meetings: [AA_WOMEN, NY_TUESDAY] });
const noProgram = meetings.buildMeetingsBlock({ message: 'Can you find me a meeting?', programField: '', userZone: 'Europe/London', now: tueNoonUtc });
check('no program, no name in the message: it asks what programs first',
  [noProgram.includes('ask what program, or programs'), noProgram.includes('Alcoholics Anonymous'), /zoom\.us/.test(noProgram)], [true, true, false]);
const two = meetings.buildMeetingsBlock({ message: 'AA and Al-Anon please', programField: '', userZone: 'Europe/London', now: tueNoonUtc, recentMessages: 'find me a meeting\nWhat programs are you looking for today?' });
check('answering with two programs brings both', two.includes('Alcoholics Anonymous:'), true);
const named = meetings.buildMeetingsBlock({ message: 'find me an AA meeting', programField: '', userZone: 'Europe/London', now: tueNoonUtc });
check('naming the program in the message brings its meetings', named.includes('"Women on the Way"'), true);
check('and only that program\'s', named.includes('Tuesday Visions'), false);
const answer = meetings.buildMeetingsBlock({
  message: 'AA', programField: '', userZone: 'Europe/London', now: tueNoonUtc,
  recentMessages: 'Can you find me a meeting?\nWhich program?',
});
check('"AA" answering "which program?" brings the meetings', answer.includes('"Women on the Way"'), true);
check('"AA" out of the blue does not', meetings.buildMeetingsBlock({ message: 'AA', programField: '', userZone: 'Europe/London', now: tueNoonUtc, recentMessages: 'I had a long day.\nHow was it?' }), '');
const afterAa = 'AA\n- "Women on the Way", today at 6pm, https://zoom.us/j/11122233344?pwd=x';
check('"any more tomorrow?" after AA stays with AA, with no program on file',
  meetings.buildMeetingsBlock({ message: 'any more tomorrow?', programField: '', userZone: 'Europe/London', now: tueNoonUtc, recentMessages: afterAa, lastUserMessage: 'AA' }).includes('"Women on the Way"'), true);
const followDa = meetings.buildMeetingsBlock({ message: 'what about Friday?', programField: 'DA', userZone: 'Europe/London', now: tueNoonUtc, recentMessages: afterAa, lastUserMessage: 'find me an AA meeting' });
check('someone in DA who just asked for AA: "what about Friday?" is still AA',
  [followDa.includes('"Women on the Way"'), followDa.includes('Tuesday Visions')], [true, false]);
check('once the talk has moved on, nothing is added',
  meetings.buildMeetingsBlock({ message: 'ok', programField: 'DA', userZone: 'Europe/London', now: tueNoonUtc, recentMessages: 'I am tired today\nThat sounds hard.', lastUserMessage: 'I am tired today' }), '');
group('Matt\'s and Mariam\'s real messages, 21 Oct');
const waReply = 'WA\n"Sober Play" today at 5:30pm, open: https://zoom.us/j/88237374526?pwd=N04';
const programsInBlock = (b) => [...b.matchAll(/^(Debtors Anonymous|Business Debtors Anonymous|Workaholics Anonymous|Underearners Anonymous|Adult Children of Alcoholics|Al-Anon|Alcoholics Anonymous|Narcotics Anonymous|Overeaters Anonymous|Sex and Love Addicts Anonymous):( a few picks[^\n]*)?$/gm)].map((x) => x[1]);
const fakeData = { generatedAt: '2026-10-20T08:00:00Z', meetings: ['DA', 'BDA', 'UA', 'WA', 'Al-Anon'].map((p, i) => ({ ...WA_DAILY, id: `x-${i}`, program: p, name: `${p} meeting` })) };
meetings._setData(fakeData);
const ask = (message, lastUserMessage) => programsInBlock(meetings.buildMeetingsBlock({ message, programField: '', userZone: 'Europe/London', now: tueNoonUtc, recentMessages: waReply, lastUserMessage }));
check('"How about right now for da" after WA means DA, not WA', ask('How about right now for da', 'WA'), ['Debtors Anonymous']);
check('"Bda?"', ask('Bda?', 'How about right now for da'), ['Business Debtors Anonymous']);
check('"Ua?"', ask('Ua?', 'Bda?'), ['Underearners Anonymous']);
check('"What about al-anob and BDA" brings both', ask('What about al-anob and BDA', 'And what about debtors anonymous meetings?'), ['Business Debtors Anonymous', 'Al-Anon']);
check('outside meeting talk, "da" is still not a program', meetings.programsIn('da da da'), []);
check('"Alanna" is not Al-Anon even in meeting talk', meetings.programsIn('Alanna said hi', { loose: true }), []);
const anyBlock = meetings.buildMeetingsBlock({ message: 'Ua?', programField: '', userZone: 'Europe/London', now: tueNoonUtc, recentMessages: waReply, lastUserMessage: 'WA' });
check('every block says it CAN look meetings up, and to drop an earlier "I can\'t"',
  [anyBlock.includes('Never say you cannot look up meetings or schedules: you can'), anyBlock.includes('If earlier in this chat you said you could not, that has changed')], [true, true]);
check('every block carries the real finder links, so none is made up (UA is .org)',
  anyBlock.includes('Underearners Anonymous https://underearnersanonymous.org/meetings-underearners-anonymous/'), true);

check('asking about another program overrides the one on file',
  meetings.buildMeetingsBlock({ message: 'any AA meetings?', programField: 'DA', userZone: 'Europe/London', now: tueNoonUtc }).includes('Tuesday Visions'), false);

group('reading NA\'s world list');
const naRow = {
  id_bigint: '177552', weekday_tinyint: '1', venue_type: '2', start_time: '00:00:00', time_zone: 'America/Chicago', formats: 'CC,VM,W',
  lang_enum: 'en', meeting_name: 'Awokenings Group', comments: '', virtual_meeting_link: 'https://us02web.zoom.us/j/9191086501',
  virtual_meeting_additional_info: 'Zoom ID 919-108-6501 PW 091999',
};
check('a good NA listing is kept', refresh.naProblem(naRow), null);
check('NA weekday 1 is Sunday, time and zone kept', (({ days, start, zone }) => ({ days, start, zone }))(refresh.naMeeting(naRow)), { days: [0], start: '00:00', zone: 'America/Chicago' });
check('NA "PW 091999" is the passcode', [refresh.naMeeting(naRow).link, refresh.naMeeting(naRow).passcode], ['https://us02web.zoom.us/j/9191086501', '091999']);
check('NA format W is women only', refresh.naMeeting(naRow).who, 'women');
check('NA with a blank time zone is left out, never guessed', refresh.naProblem({ ...naRow, time_zone: '' }), 'unknown time zone (none)');
check('NA in another language is left out', refresh.naProblem({ ...naRow, lang_enum: 'pt' }), 'language is pt');
check('an NA service committee is left out', refresh.naProblem({ ...naRow, meeting_name: 'Policy Review Subcommittee' }), 'service meeting');

group('asking for the link, told apart from a contact line (real listing text, 21 Oct)');
const asks = (t) => refresh.textProblem('X', t) === 'listing says to ask someone for the link or password';
for (const t of ['Please email us to receive the password.', 'To get the zoom password, please email women@example.com to retrieve the password.',
  'Contact morning.group@gmail.com for log in information.', 'Please email atl.group@gmail.com for the zoom link password.', 'Email Group Rep for Zoom Link!',
  'PLEASE Email nyc.rep@gmail.com for OUR 35 WEEKLY Meeting LINKS', 'Password: email us at a@b.com', 'Ask the meeting contact for login information prior to the meeting.']) {
  check(`asks: "${t.slice(0, 45)}"`, asks(t), true);
}
for (const t of ['Group email: | ua.group@gmail.com | Zoom', 'If you have problems connecting, please contact this group using the information on this listing.',
  'Join Zoom Meeting | Meeting ID: 811 0517 7232 | Passcode: 1212 | One tap mobile | call-in number', 'Contact: a.b@c.com for questions about the group']) {
  check(`does not ask: "${t.slice(0, 45)}"`, asks(t), false);
}

group('reading OA meeting pages');
const oaPage = (head, online) => `<h1>Meeting 800011</h1><p>Meeting search</p><p>${head}</p><p>Meeting #: 800011</p><p>Online</p>
  <p>Meeting details:</p><p>Spoken Language</p><p>:</p><p>English</p><p>Visitor Access</p><p>:</p><p>Closed</p><p>Specific Topic</p><p>:</p><p>Meditation</p>
  <p>Location &amp; access:</p><p>Online meeting access</p>${online}<p>Phone meeting access</p>`;
const oaGood = refresh.parseOaPage(oaPage('<span>Saturday 12:00 PM</span><span>Eastern Time</span><span>⁦Meets Once a week⁩</span>',
  '<p>Join the meeting (full link provided).</p><a href="https://zoom.us/j/98842499977?pwd=K0hs">Join meeting</a><p>Meeting ID:</p><p>988 4249 9977</p><p>Passcode:</p><p>1212</p>'));
check('a good OA page is kept', refresh.oaProblem(oaGood), null);
const oaM = refresh.oaMeeting(oaGood, { id: 15706, link: 'https://oa.org/meetings/800011/', modified: '2026-08-13T13:11:20', class_list: ['specific_focus-women'] });
check('OA day, time and zone', (({ days, start, zone }) => ({ days, start, zone }))(oaM), { days: [6], start: '12:00', zone: 'America/New_York' });
check('a nameless OA meeting is called by number and topic', oaM.name, 'OA meeting #800011 (Meditation)');
check('OA women focus is marked', oaM.who, 'women');
check('"Ask the meeting contact for login information" is left out',
  refresh.oaProblem(refresh.parseOaPage(oaPage('<span>Monday 7:00 AM</span><span>Pacific Time</span>', '<p>Ask the meeting contact for login information prior to the meeting.</p><a href="https://zoom.us/join">Join meeting</a>'))),
  'listing says to ask someone for the link or password');
check('an OA zone we cannot map exactly is left out',
  refresh.oaProblem(refresh.parseOaPage(oaPage('<span>Monday 7:00 AM</span><span>Greenwich Mean Time</span>', '<a href="https://zoom.us/j/98842499977?pwd=K">Join</a>'))),
  'time zone not mapped exactly (Greenwich Mean Time)');

group('reading SLAA listings (the SLAA Virtual calendar)');
const slaaIcs = (over = {}) => {
  const f = { SUMMARY: 'Daily 10th Step (UK)', DESCRIPTION: 'ID: 895 2261 1873\\n\\nPasscode: **serenity**\\n\\nhttps://us02web.zoom.us/j/89522611873\\n\\nQuestions? Email: mailto:x@example.com\\n\\n',
    CATEGORIES: 'Standard Meeting', 'DTSTART;TZID=America/New_York': '20250105T210000', 'DTEND;TZID=America/New_York': '20250105T220000', 'LAST-MODIFIED': '20260202T000000Z', RRULE: 'FREQ=WEEKLY', ...over };
  return refresh.parseIcs(`BEGIN:VEVENT\r\nUID:TU1\r\n${Object.entries(f).map(([k, v]) => `${k}:${v}`).join('\r\n')}\r\nEND:VEVENT`)[0];
};
check('a good SLAA listing is kept (a contact email is not "email for the link")', refresh.slaaProblem(slaaIcs(), now), null);
check('SLAA id, day, time, zone, and the passcode without its bold marks',
  (({ id, program, days, start, end, zone, passcode, link }) => ({ id, program, days, start, end, zone, passcode, link }))(refresh.slaaMeeting(slaaIcs())),
  { id: 'slaa-TU1', program: 'SLAA', days: [0], start: '21:00', end: '22:00', zone: 'America/New_York', passcode: 'serenity', link: 'https://us02web.zoom.us/j/89522611873' });
check('SLAA every day', [refresh.slaaProblem(slaaIcs({ RRULE: 'FREQ=DAILY' }), now), refresh.slaaMeeting(slaaIcs({ RRULE: 'FREQ=DAILY' })).days], [null, [0, 1, 2, 3, 4, 5, 6]]);
check('SLAA on two days', refresh.slaaMeeting(slaaIcs({ RRULE: 'FREQ=WEEKLY;BYDAY=SU,TH' })).days, [0, 4]);
check('SLAA every other day, every other week and monthly are left out', ['FREQ=DAILY;INTERVAL=2', 'FREQ=WEEKLY;INTERVAL=2', 'FREQ=MONTHLY'].map((RRULE) => refresh.slaaProblem(slaaIcs({ RRULE }), now)), ['not weekly', 'not weekly', 'not weekly']);
check('SLAA series that ended or has not started', [refresh.slaaProblem(slaaIcs({ RRULE: 'FREQ=WEEKLY;UNTIL=20250601T000000Z' }), now), refresh.slaaProblem(slaaIcs({ 'DTSTART;TZID=America/New_York': '20990105T210000' }), now)], ['series has ended', 'series has not started yet']);
check('SLAA women only comes from the category', refresh.slaaMeeting(slaaIcs({ CATEGORIES: "HOW\\,Women's Meeting" })).who, 'women');
check('SLAA men only comes from the category', refresh.slaaMeeting(slaaIcs({ CATEGORIES: "Meditation Meeting\\,Men's Meeting" })).who, 'men');
check('SLAA in another language, and service events, are left out', [slaaIcs({ SUMMARY: 'SLAA Norsk Møte (Norwegian)' }), slaaIcs({ CATEGORIES: 'Arabic language' }), slaaIcs({ CATEGORIES: 'Events & Services' })].map((e) => refresh.slaaProblem(e, now)),
  ['not in English', 'not in English', 'an event or service meeting']);
for (const ask of ['PW: email mailto:x@example.com', 'Password: please email mailto:x@example.com', 'To join this Zoom Meeting\\, please email: mailto:x@example.com', 'Click_Here: https://slaadvi.org/request-meeting-information/ to Request the Password']) {
  check(`SLAA "${ask.slice(0, 40)}" is left out`, refresh.slaaProblem(slaaIcs({ DESCRIPTION: `${ask}\\n\\nhttps://us02web.zoom.us/j/89522611873` }), now), 'listing says to ask someone for the link or password');
}

group('reading the new directories');
check('a phone number is never taken for a Zoom id', refresh.zoomFrom('Call 412-924-7162 access 947757'), null);
check('"Zoom ID# 432860084" becomes a link', refresh.zoomFrom('ZOOM ONLY Zoom ID# 432860084 Password 135048').link, 'https://zoom.us/j/432860084');
check('dashes in an id', refresh.zoomFrom('ZOOM 854-5637-9820 access code 646293').meetingId, '85456379820');
check('the href wins over a copy broken up by markup',
  refresh.zoomFrom('<a href="https://us06web.zoom.us/j/81479436405?pwd=Q7vM.1">https://us06web.zoom.us/j/<u></u>8147<u></u>9436405?pwd=<u></u>Q7vM.1</a>').link,
  'https://us06web.zoom.us/j/81479436405?pwd=Q7vM.1');
check('a passcode after a colon', refresh.passcodeFrom('Zoom ID: 999 3559 8599 | Passcode: ACASydney |'), 'ACASydney');
check('a numeric passcode without a colon', refresh.passcodeFrom('Zoom ID# 432860084 Password 135048'), '135048');
check('"Passcode: Email us" is not a passcode', refresh.passcodeFrom('ID: 853 5353 0603 Passcode: Email aabossiercity@gmail.com'), null);
check('"the password for the meeting" is not a passcode', refresh.passcodeFrom('To get the password for the meeting, please write'), null);
check('a pwd= token inside a link is not something to type', refresh.passcodeFrom('https://zoom.us/j/81105177232?pwd=MYZHk9ggWM6ODKS5mdbL'), null);
check('trailing full stop is dropped', refresh.passcodeFrom('Passcode: 296471.'), '296471');
check('"Password-First164" is First164', refresh.passcodeFrom('Connection Instructions | Password-First164 |'), 'First164');
check('Al-Anon times', refresh.alAnonWhen('Tuesday 08:15 PM'), { day: 2, start: '20:15' });
check('Al-Anon around the clock is left out', refresh.alAnonProblem({ is_24_7: true, url: 'https://zoom.us/j/12345678901?pwd=a', languages: 'English', times: '', timezone: 'America/Chicago' }), 'runs around the clock, no fixed time');
const acaRow = {
  SID: '6193', MeetName: 'Men of ACA', LangValue: 'English', DayCode: '4', Time_Local: '11:30 am', Timezone: 'America/Los_Angeles',
  Location: '<p>ZOOM Id# 805 888 1234<br />Password: Healing</p>', virtualInfo: '', Notes: '', other_notes: '', OpenClosed: 'O', Type: 'Men-Only, ', LastUpdate: '2026-10-19 00:00:00',
};
check('a good ACA listing is kept', refresh.acaProblem(acaRow, now), null);
check('ACA day code 4 is Wednesday', refresh.acaMeeting(acaRow).days, [3]);
check('ACA id is unique per day and time', refresh.acaMeeting(acaRow).id, 'aca-6193-3-1130');
check('ACA escaped quotes in a name are undone', refresh.acaMeeting({ ...acaRow, MeetName: "Tony A\\'s Steps U.S." }).name, "Tony A's Steps U.S.");
check('ACA time and zone', [refresh.acaMeeting(acaRow).start, refresh.acaMeeting(acaRow).zone], ['11:30', 'America/Los_Angeles']);
check('ACA keeps the meeting\'s own number and the link that opens just it (26 Oct: only the search page and a Zoom ID)',
  [refresh.acaMeeting({ ...acaRow, WSONumber: 'WEB0577' }).source, refresh.acaMeeting({ ...acaRow, WSONumber: 'WEB0577' }).listingNumber],
  ['https://adultchildren.org/meeting-search/?meeting=WEB0577', 'WEB0577']);
check('ACA without a number keeps the search page', [refresh.acaMeeting(acaRow).source, refresh.acaMeeting(acaRow).listingNumber], ['https://adultchildren.org/meeting-search/', null]);
check('ACA men-only is marked', refresh.acaMeeting(acaRow).who, 'men');
check('ACA "Women Only", no hyphen, is marked too', refresh.acaMeeting({ ...acaRow, Type: 'Women Only, LGBTQ+, ' }).who, 'women');
check('an ACA teen meeting is left out', refresh.acaProblem({ ...acaRow, Type: 'ACA Teen (Ages 12 to 18), ' }, now), 'teen meeting');
check('ACA link and passcode from typed text', [refresh.acaMeeting(acaRow).link, refresh.acaMeeting(acaRow).passcode], ['https://zoom.us/j/8058881234', 'Healing']);
check('ACA "email for the password" is left out',
  refresh.acaProblem({ ...acaRow, Location: '<p>Meeting ID: 860 0737 0131</p><p>Please email acapathwaytohope@gmail.com for the password.</p>' }, now) !== null, true);

const ics = (extra, rule = 'FREQ=WEEKLY;BYDAY=TU,TH', desc = 'Join Zoom Meeting <a href="https://www.google.com/url?q=https://us06web.zoom.us/j/81105177232%3Fpwd%3DMYZ.1&amp;sa=D">link</a>') => [
  'BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'DTSTART;TZID=America/New_York:20250107T193000', 'DTEND;TZID=America/New_York:20250107T203000',
  `RRULE:${rule}`, 'UID:abc123@google.com', 'SUMMARY:Neurodiversity and UA', `DESCRIPTION:${desc}`, 'LAST-MODIFIED:20260310T120000Z', 'STATUS:CONFIRMED', ...extra, 'END:VEVENT', 'END:VCALENDAR',
].join('\r\n');
const [uaGood] = refresh.parseIcs(ics([]));
check('a weekly UA calendar meeting is kept', refresh.uaProblem(uaGood, now), null);
check('its days, time and zone', (({ days, start, zone }) => ({ days, start, zone }))(refresh.uaMeeting(uaGood)), { days: [2, 4], start: '19:30', zone: 'America/New_York' });
check('the Google redirect is unwrapped to the real link', refresh.uaMeeting(uaGood).link, 'https://us06web.zoom.us/j/81105177232?pwd=MYZ.1');
check('a series that has ended is left out', refresh.uaProblem(refresh.parseIcs(ics([], 'FREQ=WEEKLY;UNTIL=20260122T045959Z;BYDAY=TU'))[0], now), 'series has ended');
check('every other week is left out', refresh.uaProblem(refresh.parseIcs(ics([], 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU'))[0], now), 'not weekly');
check('a group that shifts with daylight saving is left out',
  refresh.uaProblem(refresh.parseIcs(ics([], undefined, 'https://zoom.us/j/9267004753?pwd=Q (due to Daylight Savings Time)'))[0], now), 'listing says its time moves with daylight saving');
check('a Farsi-speaking group is left out',
  refresh.uaProblem(refresh.parseIcs(ics([]).replace('SUMMARY:Neurodiversity and UA', 'SUMMARY:Mohajeran UA (Farsi speaking)'))[0], now), 'not in English');

group('Bilal\'s QA, 22 Oct: Pakistan, just after midnight there');
const SAT_UA = {
  id: 'ua-2', program: 'UA', name: 'Saturday-LGBTQ2SIA+ UA Rainbow Recovery', days: [6], start: '10:30', zone: 'America/New_York',
  link: 'https://us02web.zoom.us/j/85752382310', passcode: 'Being', access: null, who: null,
  source: 'https://underearnersanonymous.org/meetings-underearners-anonymous/',
};
const AA_2222 = {
  id: 'aa-2', program: 'AA', name: '22:22 Presents: The Wheel of Surrender  - Daily 9:00 PM PST', days: [4], start: '21:00', zone: 'America/Los_Angeles',
  link: 'https://us06web.zoom.us/j/88007279944?pwd=B.1', passcode: null, access: 'open', who: null,
  source: 'https://aa-intergroup.org/meetings/2222-presents-the-wheel-of-surrender-4',
};
const DA_3141 = {
  id: 'da-3141', program: 'DA', name: 'Together We Prosper', days: [4], start: '12:00', zone: 'America/New_York',
  link: 'https://zoom.us/j/81990424358', meetingId: '81990424358', passcode: '382437', access: 'open',
  source: 'https://www.debtorsanonymous.org/meeting-search-detail/?mid=3141',
};
meetings._setData({ generatedAt: '2026-10-22T07:58:00Z', meetings: [SAT_UA, AA_2222, DA_3141] });
const pkMidnight = at('2026-10-22T19:07:44Z'); // Friday 12:07am in Pakistan, still Thursday in UTC
const uaPk = meetings.buildMeetingsBlock({ message: 'Can you find me an online ua meeting tomorrow after 7 PM Pakistan time?', programField: '', userZone: 'Asia/Karachi', now: pkMidnight });
check('it is told it is already Friday where they are', uaPk.includes('it is now Friday 23 October, 12:07am'), true);
check('the Saturday meeting says Saturday 24 October, not just "tomorrow"',
  uaPk.includes('- tomorrow, Saturday 24 October, at 7:30pm | "Saturday-LGBTQ2SIA+ UA Rainbow Recovery" | listed as Saturday 24 October, 10:30am America/New_York time (UTC-4)'), true);
const aaPk = meetings.buildMeetingsBlock({ message: 'Can you find an online AA meeting today?', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-22T19:11:48Z') });
check('9pm Pacific is 9am in Pakistan, and the "9:00 PM PST" in its name is gone',
  aaPk.includes('- today, Friday 23 October, at 9am (in 8 hours 48 minutes) | "22:22 Presents: The Wheel of Surrender" | listed as Thursday 22 October, 9pm America/Los_Angeles time (UTC-7)'), true);
check('it is told a time in a name is never their time', aaPk.includes('never its time for them'), true);
const aaPkAfter7 = meetings.buildMeetingsBlock({ message: 'Can you find an online AA meeting today after 7 PM Pakistan time?', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-22T19:11:48Z') });
check('asked for after 7pm, the 9am one is not offered at all', aaPkAfter7.includes('Wheel of Surrender'), false);
const daPk = meetings.buildMeetingsBlock({ message: 'Can you find me an online DA meeting today after 7 PM Pakistan time?', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-22T14:26:57Z') });
check('each meeting carries its own official listing, to show when asked',
  daPk.includes('| passcode 382437 | source https://www.debtorsanonymous.org/meeting-search-detail/?mid=3141'), true);
check('questioned, it stands by the list instead of taking it back', daPk.includes('If they question a meeting, do not take it back'), true);
check('schedule tags at the end of a name go, the rest of the name stays', [
  meetings.cleanName('UA Prosper Team - 30 mins (4.30pm UK)'),
  meetings.cleanName("'Women's Fellowship Corner' Monday 05:30 PM PST"),
  meetings.cleanName('SLAA Step 11 Group Meditation Daily 7:05 AM Eastern Time'),
  meetings.cleanName("Sisters in Sobriety Texas - 8 PM Women's Closed Meeting Of Alcoholics Anonymous"),
  meetings.cleanName('6am Sunrisers Meeting'),
], ['UA Prosper Team - 30 mins', "'Women's Fellowship Corner'", 'SLAA Step 11 Group Meditation', "Sisters in Sobriety Texas - 8 PM Women's Closed Meeting Of Alcoholics Anonymous", '6am Sunrisers Meeting']);
const askedAgain = meetings.buildMeetingsBlock({
  message: 'I couldn\'t find the Zoom details through that page. Can you provide the official source for meeting ID 81990424358 and passcode 382437?',
  programField: '', userZone: 'Asia/Karachi', now: at('2026-10-22T16:22:36Z'),
  recentMessages: 'Please share the official listing\nHere it is: https://www.debtorsanonymous.org/meeting-search-detail/?mid=3141',
  lastUserMessage: 'Please share the official listing for "Together We Prosper"',
});
check('asked about a meeting it gave, after it started and with no program named: it still has it, with its source',
  [/ask what program/.test(askedAgain), askedAgain.includes('- started 23 minutes ago (Thursday 22 October, 9pm) | "Together We Prosper"'), askedAgain.includes('source https://www.debtorsanonymous.org/meeting-search-detail/?mid=3141')],
  [false, true, true]);
check('a meeting ID typed with spaces is still found', meetings.alreadyGiven('is 819 9042 4358 right?', { meetings: [DA_3141] }).length, 1);
check('how soon, in words', [meetings.startsIn(at('2026-10-20T13:34:00Z'), tueNoonUtc), meetings.startsIn(at('2026-10-20T13:00:00Z'), tueNoonUtc), meetings.startsIn(at('2026-10-20T12:01:00Z'), tueNoonUtc), meetings.startsIn(at('2026-10-21T13:00:00Z'), tueNoonUtc)],
  ['in 1 hour 34 minutes', 'in 1 hour', 'in 1 minute', '']);
const NIGHT_A = { ...DA_3141, id: 'da-n1', name: 'Night One', meetingId: null, link: 'https://zoom.us/j/11111111111', days: [4], start: '17:00', zone: 'America/New_York' };
const NIGHT_B = { ...NIGHT_A, id: 'da-n2', name: 'Night Two', link: 'https://zoom.us/j/22222222222', start: '17:00', zone: 'America/New_York' };
const NIGHT_C = { ...NIGHT_A, id: 'da-n3', name: 'Night Three', link: 'https://zoom.us/j/33333333333', start: '18:00', zone: 'America/New_York' };
meetings._setData({ generatedAt: '2026-10-22T07:58:00Z', meetings: [NIGHT_A, NIGHT_B, NIGHT_C, DA_3141] });
const twoAm = meetings.buildMeetingsBlock({ message: 'I need a DA meeting right now', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-22T21:05:00Z') });
check('up at 2am: a meeting that just started and the next one are offered, not two at the same time',
  [twoAm.includes('- started 5 minutes ago (Friday 23 October, 2am) | "Night One"'), twoAm.includes('"Night Two"'), twoAm.includes('- today, Friday 23 October, at 3am (in 55 minutes) | "Night Three"')], [true, false, true]);
check('and it is told why those are outside the usual hours', twoAm.includes('They are up late'), true);
const twoPm = meetings.buildMeetingsBlock({ message: 'I need a DA meeting', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-22T09:05:00Z') });
check('in the daytime, night meetings are still left out', twoPm.includes('"Night Three"'), false);
check('weekdays named in a message', [meetings.weekdaysIn('what about Saturday?'), meetings.weekdaysIn('any weds or thurs ones'), meetings.weekdaysIn('the sun sat on the mat')], [[6], [3, 4], []]);

group('fast enough with thousands of meetings');
const many = Array.from({ length: 3000 }, (_, i) => ({
  ...AA_WOMEN, id: `aa-${i}`, who: null, days: [i % 7], start: `${String(i % 24).padStart(2, '0')}:${i % 2 ? '30' : '00'}`,
  zone: ['America/New_York', 'America/Los_Angeles', 'Europe/London', 'Australia/Sydney'][i % 4],
}));
meetings._setData({ generatedAt: '2026-10-20T08:00:00Z', meetings: many });
const t0 = Date.now();
const big = meetings.buildMeetingsBlock({ message: 'Any AA meetings?', programField: 'AA', userZone: 'Europe/London', now: tueNoonUtc });
const took = Date.now() - t0;
console.log(`      (3,000 meetings: ${took} ms)`);
check('3,000 meetings in under half a second', took < 500, true);
const minutesOf = (x) => { const [h, mi] = x[1].split(':').map(Number); return (h % 12 + (x[2] === 'pm' ? 12 : 0)) * 60 + (mi || 0); };
const todays = [...big.matchAll(/^- today, [A-Za-z]+ \d+ [A-Za-z]+, at ([0-9:]+)(am|pm)( \(in [^)]+\))? \|/gm)].map(minutesOf);
const tomorrows = [...big.matchAll(/^- tomorrow, [A-Za-z]+ \d+ [A-Za-z]+, at ([0-9:]+)(am|pm)( \(in [^)]+\))? \|/gm)].map(minutesOf);
check('two days, at most four a day', [(big.match(/^- [^|\n]+ \| "/gm) || []).length <= 8, tomorrows.length], [true, 4]);
check('today\'s choices are spread out, not all starting now',
  todays.length >= 2 && todays.every((t, i) => i === 0 || t - todays[i - 1] >= 120), true);
check('a whole day has a morning, midday, afternoon and evening meeting (22 Oct: none after 7pm)',
  [tomorrows.some((t) => t < 11 * 60), tomorrows.some((t) => t >= 11 * 60 && t < 15 * 60), tomorrows.some((t) => t >= 15 * 60 && t < 19 * 60), tomorrows.some((t) => t >= 19 * 60)], [true, true, true, true]);
const satAsked = meetings.buildMeetingsBlock({ message: 'any AA meetings on Saturday?', programField: 'AA', userZone: 'Europe/London', now: tueNoonUtc });
check('a weekday they name is added to the list', /^- Saturday 24 October at /m.test(satAsked), true);
check('and not when they name none', /^- Saturday 24 October at /m.test(big), false);

group('what they ask for (Bilal\'s re-test on the fixed build, 23 Oct)');
// "after 7 PM" starts at 7:01: a meeting at 7 is not after 7 (26 Oct, item 2).
check('a time read from a message', [
  meetings.timeWindowIn('aa tonight after 7 PM Pakistan time'),
  meetings.timeWindowIn('starting strictly after 7 PM'),
  meetings.timeWindowIn('between 6 and 9pm'),
  meetings.timeWindowIn('anything before 10am?'),
  meetings.timeWindowIn('tomorrow evening'),
  meetings.timeWindowIn('after 19:30'),
  meetings.timeWindowIn('after noon'),
], [{ from: 1141, to: 1440 }, { from: 1141, to: 1440 }, { from: 1080, to: 1260 }, { from: 360, to: 600 }, { from: 1020, to: 1440 }, { from: 1171, to: 1440 }, { from: 721, to: 1440 }]);
check('no time when the hour is a guess or there is none',
  [meetings.timeWindowIn('any after 7?'), meetings.timeWindowIn('from 2 programs'), meetings.timeWindowIn('can you find me a meeting')], [null, null, null]);
check('who they want',
  ['Is there an online ACA meeting for women tomorrow evening?', 'any mens meetings', 'meetings open to all genders', 'men and women welcome', 'I have a meeting with my boss', 'Amen to that, any meetings'].map(meetings.genderAsked),
  ['women', 'men', 'all', 'all', null, null]);
check('more days',
  ['Anymore the following days.', 'Al Anon meetings this week instead', 'any this weekend?', 'any tomorrow?'].map((t) => { const a = meetings.askIn(t); return [a.week, a.days]; }),
  [[true, []], [true, []], [false, [6, 0]], [false, []]]);

// Saturdays in New York, 10am to 12:30pm, which is 7pm to 9:30pm in Pakistan.
const satNy = (i, hhmm, who = null, program = 'AA') => ({
  id: `sat-${program}-${i}`, program, name: `Saturday ${program} ${i}`, days: [6], start: hhmm, zone: 'America/New_York',
  link: `https://us02web.zoom.us/j/9${String(i).padStart(9, '0')}`, passcode: null, access: 'open', who,
});
meetings._setData({ generatedAt: '2026-10-22T07:58:00Z', meetings: [
  satNy(1, '10:00'), satNy(2, '10:30'), satNy(3, '11:00'), satNy(4, '11:30'), satNy(5, '12:00'), satNy(6, '12:30', 'women'),
  satNy(7, '09:00', 'women', 'ACA'), satNy(8, '10:00', null, 'ACA'), satNy(9, '12:00', 'men', 'ACA'),
] });
const friEvePk = at('2026-10-23T16:20:00Z'); // Friday 9:20pm in Pakistan
const strict = meetings.buildMeetingsBlock({ message: 'Find an AA meeting tomorrow starting strictly after 7 PM Pakistan time. Exclude anything starting exactly at 7 PM.', programField: 'DA, BDA, UA, AA', userZone: 'Asia/Karachi', now: friEvePk });
const satLines = strict.match(/^- tomorrow, Saturday 24 October, at [^|]+\| "Saturday AA \d"/gm) || [];
check('"strictly after 7pm": several after 7pm, not only the one at 7 (23 Oct: "no match on my list")',
  [satLines.length >= 4, strict.includes('at 7:30pm | "Saturday AA 2"')], [true, true]);
check('and it is told these are only some of what it holds',
  [strict.includes('a few picks from the 6 you hold'), strict.includes('never say there is none, that your list ends tomorrow')], [true, true]);
check('who may come comes from the line, never from a name (23 Oct: Rainbow Recovery)', strict.includes('never tell them they cannot go because of a name'), true);
check('in person: the finder first, no "I can\'t" opening',
  [strict.includes('If they want one in person, lead with the official finder'), strict.includes('Do not open with what you cannot do')], [true, true]);
const acaWomen = meetings.buildMeetingsBlock({ message: 'Is there an online ACA meeting for women tomorrow evening?', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-23T16:35:00Z') });
check('a women\'s ACA meeting asked for is offered, a men\'s one is not (23 Oct: "I don\'t hold a women-only ACA meeting")',
  [acaWomen.includes('"Saturday ACA 7"'), acaWomen.includes('women only'), acaWomen.includes('"Saturday ACA 9"'), acaWomen.includes('women\'s meetings first')], [true, true, false, true]);
const acaAll = meetings.buildMeetingsBlock({ message: 'any ACA meetings tomorrow evening open to all genders?', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-23T16:35:00Z') });
check('"open to all genders": no women- or men-only ones',
  [acaAll.includes('"Saturday ACA 8"'), acaAll.includes('"Saturday ACA 7"'), acaAll.includes('"Saturday ACA 9"')], [true, false, false]);
const drift = meetings.buildMeetingsBlock({
  message: 'Any more tomorrow? Please show only meetings open to all genders, starting after 7 PM Pakistan time, and include the meeting date.',
  programField: 'DA, BDA, UA, AA, Al-Anon, NA, OA, GA, ACA, SLAA, WA', userZone: 'Asia/Karachi', now: at('2026-10-23T16:04:00Z'),
  recentMessages: 'provide my ai sponsor dashboad link\nHere you go: https://getaisponsor.com/ai-sponsor-settings.html?t=x#week',
  lastUserMessage: 'provide my ai sponsor dashboad link',
  earlierAsks: ['Can you find me a meeting?', 'aa tonight after 7 PM Pakistan time', 'provide my ai sponsor dashboad link'],
});
check('"any more tomorrow?" after an unrelated question stays with the AA they asked for (23 Oct: drifted to DA)', programsInBlock(drift), ['Alcoholics Anonymous']);
const following = meetings.buildMeetingsBlock({ message: 'Anymore the following days.', programField: 'DA, AA', userZone: 'Asia/Karachi', now: friEvePk, lastUserMessage: 'I am talking about AA meeting tomorrow after 7pm Pakistan time.', recentMessages: 'I am talking about AA meeting tomorrow after 7pm Pakistan time.\nHere are AA meetings tomorrow after 7pm' });
check('a follow-up keeps the time they just asked for, over the whole week (and "after 7pm" leaves out 7pm)',
  [following.includes('all inside the time they asked for'), following.includes('for each day of the coming week'), /at 7pm \| "Saturday AA 1"/.test(following), /at 7:30pm \| "Saturday AA 2"/.test(following), /^- [^\n]*at (10|11)am \|/m.test(following)], [true, true, false, true, false]);
meetings._setData({ generatedAt: '2026-10-22T07:58:00Z', meetings: [{ ...satNy(10, '10:30', null, 'UA'), access: null }] });
check('a listing that gives neither open nor closed says so on the line (23 Oct: Rainbow Recovery)',
  meetings.buildMeetingsBlock({ message: 'UA meetings tomorrow?', programField: '', userZone: 'Asia/Karachi', now: friEvePk }).includes('"Saturday UA 10" | listed as Saturday 24 October, 10:30am America/New_York time (UTC-4) | open or closed not stated on its listing |'), true);
check('a long earlier message with "na" in it is not NA',
  programsInBlock(meetings.buildMeetingsBlock({ message: 'any meetings?', programField: 'DA, AA', userZone: 'Asia/Karachi', now: friEvePk, earlierAsks: ['na I told him I am not going back there again because it hurts too much'] })), []);

group('the days they name (Bilal\'s re-test, 26 Oct: "no matching entry" for four days that had dozens)');
const monPk = at('2026-10-26T16:54:00Z'); // Monday 9:54pm in Pakistan
const labels = (t, now = monPk) => meetings.datesIn(t, 'Asia/Karachi', now).map((x) => x.label);
check('a date range, the way he wrote it',
  labels('Find online Al Anon meetings from 28 October through 1 November 2026. Show at least one available meeting for each day in Pakistan time'),
  ['Wednesday 28 October', 'Thursday 29 October', 'Friday 30 October', 'Saturday 31 October', 'Sunday 1 November']);
check('a range with weekdays in it, and one written month first',
  [labels('from Monday 26 October through Sunday 1 November 2026').length, labels('Any for October 31?')], [7, ['Saturday 31 October']]);
check('one date, tomorrow, a weekday',
  [labels('Find online Al Anon meetings for Saturday, 31 October 2026, at any time'), labels('Anymore meetings tomorrow?'), labels('what about Thursday?')],
  [['Saturday 31 October'], ['Tuesday 27 October'], ['Thursday 29 October']]);
check('no date in it, or a number that is not one',
  [labels('can you find me a meeting'), labels('"1 Day at a Time (1DAAT)" at 7am'), labels('Any for 25 October?')], [[], [], []]);
check('"at any time" is the whole day', meetings.timeWindowIn('at any time in Pakistan time'), { from: 0, to: 1440 });
const afg = (i, name, days, start, zone) => ({
  id: `afg-${i}`, program: 'Al-Anon', name, days, start, zone, link: `https://us02web.zoom.us/j/8${String(i).padStart(9, '0')}`, passcode: null, access: 'open', who: null,
});
meetings._setData({ generatedAt: '2026-10-26T11:17:00Z', meetings: [
  afg(1, 'Serenity 4 ME AFG', [3], '10:00', 'America/New_York'),
  afg(2, 'Friday Hope AFG', [5], '09:00', 'Europe/London'),
  afg(3, 'Legacy Study AFG', [6], '09:00', 'America/Chicago'),
  afg(4, 'First Things First AFG - UK', [6], '09:00', 'Europe/London'),
  afg(5, 'Just for Today AFG', [6], '11:00', 'Europe/Dublin'),
  afg(6, 'AFG LGBTQA', [0], '08:00', 'America/Los_Angeles'),
  afg(7, 'Serenity Nite Live AFG', [6], '21:00', 'America/Chicago'),
] });
const range = meetings.buildMeetingsBlock({ message: 'Find online Al Anon meetings from 28 October through 1 November 2026. Show at least one available meeting for each day in Pakistan time, with exact dates and official sources. If a day has no matching entry, clearly identify it.', programField: 'DA, BDA, UA, AA, Al-Anon, NA, OA, GA, ACA, SLAA, WA', userZone: 'Asia/Karachi', now: monPk });
check('every day of the range is in front of the sponsor',
  ['Wednesday 28 October', 'Friday 30 October', 'Saturday 31 October', 'Sunday 1 November'].map((d) => range.includes(`- ${d} at`)), [true, true, true, true]);
check('with a count per day checked against everything held, and a real none',
  range.includes('at a sensible hour for them (7am to 10pm, Asia/Karachi time; meetings starting between 10pm and 7am are not in it), by day: Wednesday 28 October: 1 fit, 1 of them shown below; Thursday 29 October: none; Friday 30 October: 1 fit, 1 of them shown below; Saturday 31 October: 3 fit, 2 of them shown below; Sunday 1 November: 2 fit, 2 of them shown below.'), true);
check('and told a counted none is a real none', range.includes('A day it gives as none really has none'), true);
check('nothing outside the range', /^- (today|tomorrow), /m.test(range), false);
const namedThree = meetings.buildMeetingsBlock({ message: 'Find online Al Anon meetings for Saturday, 31 October 2026, at any time in Pakistan time. Do you have “Legacy Study AFG,” “First Things First AFG,” or “Just for Today AFG” on that date?', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-26T16:58:00Z') });
check('the three he named are all there for Saturday 31 October ("Just for Today AFG": "unknown, not confirmed absent")',
  ['Legacy Study AFG', 'First Things First AFG - UK', 'Just for Today AFG'].map((n) => new RegExp(`^- Saturday 31 October at [^|]+\\| "${n}"`, 'm').test(namedThree)), [true, true, true]);
check('Just for Today AFG at 11am Dublin is 4pm in Pakistan (Ireland is back on GMT by then)', namedThree.includes('- Saturday 31 October at 4pm | "Just for Today AFG"'), true);
check('a quoted name only matches meetings of the program asked about',
  meetings.namedIn('any DA meetings? “Legacy Study AFG”', { meetings: [afg(3, 'Legacy Study AFG', [6], '09:00', 'America/Chicago')] }, ['DA']).length, 0);

group('a time window, both ends and the zone it is in (Bilal\'s re-test, 26 Oct: a 10am meeting offered for "after 10 AM")');
check('after and before together, "from" keeps the hour, "until" keeps it too', [
  meetings.timeWindowIn('starting after 10 AM and before 3 PM New York time'),
  meetings.timeWindowIn('anything from 10am'),
  meetings.timeWindowIn('no earlier than 7pm'),
  meetings.timeWindowIn('no later than 9pm'),
  meetings.timeWindowIn('until 3pm'),
], [{ from: 601, to: 900 }, { from: 600, to: 1440 }, { from: 1140, to: 1440 }, { from: 360, to: 1261 }, { from: 360, to: 901 }]);
check('the zone they ask in, not where they are', [
  meetings.zoneIn('For this request only, use America/New_York. Find online AA meetings on Tuesday, 27 October 2026, starting after 10 AM and before 3 PM New York time. Show each result in both New York and Pakistan time.', 'Asia/Karachi'),
  meetings.zoneIn('Any online AA meetings tomorrow after 7 PM Pakistan time?', 'Asia/Karachi'),
  meetings.zoneIn('any after 7pm EST?', 'Asia/Karachi'),
  meetings.zoneIn('is "6 am EST Check-up from the Neck Up" open?', 'Asia/Karachi'),
  meetings.zoneIn('I live in the eastern part of town', 'Asia/Karachi'),
], ['America/New_York', null, 'America/New_York', null, null]);
const tueNy = (i, hhmm) => ({
  id: `tue-${i}`, program: 'AA', name: `Tuesday AA ${i}`, days: [2], start: hhmm, zone: 'America/New_York',
  link: `https://us02web.zoom.us/j/7${String(i).padStart(9, '0')}`, passcode: null, access: 'open', who: null,
});
meetings._setData({ generatedAt: '2026-10-26T11:17:00Z', meetings: [tueNy(1, '10:00'), tueNy(2, '10:30'), tueNy(3, '14:59'), tueNy(4, '15:00'), tueNy(5, '06:00')] });
const nyAsk = meetings.buildMeetingsBlock({
  message: 'For this request only, use America/New_York. Find online AA meetings on Tuesday, 27 October 2026, starting after 10 AM and before 3 PM New York time. Search your available list again rather than only filtering the four meetings above. Include official listings and show each result in both New York and Pakistan time.',
  programField: 'DA, BDA, UA, AA, Al-Anon, NA, OA, GA, ACA, SLAA, WA', userZone: 'Asia/Karachi', now: at('2026-10-26T16:01:00Z'),
});
check('10am and 3pm New York are out, 10:30am and 2:59pm are in',
  ['"Tuesday AA 1"', '"Tuesday AA 2"', '"Tuesday AA 3"', '"Tuesday AA 4"', '"Tuesday AA 5"'].map((n) => nyAsk.includes(n)), [false, true, true, false, false]);
check('each line gives Pakistan and New York time, worked out', nyAsk.includes('- tomorrow, Tuesday 27 October, at 7:30pm | Tuesday 27 October at 10:30am America/New_York time | "Tuesday AA 2"'), true);
check('the count is for the window in New York, with how many are shown', nyAsk.includes('by day: Tuesday 27 October: 2 fit, 2 of them shown below.'), true);
check('and it is told the zone it was asked in', nyAsk.includes('They asked about days and times in America/New_York'), true);
check('"show all" and "all matches" are asks for all, "all genders" is not',
  ['Show all online AA meetings available in your list for Tuesday', 'Include all matches and distinguish missing data', 'Please show only meetings open to all genders, starting after 7 PM', 'any AA tomorrow?'].map((t) => meetings.askIn(t).all),
  [true, true, false, false]);
const allAsk = meetings.buildMeetingsBlock({ message: 'Show all online AA meetings available in your list for Tuesday, 27 October 2026, in Pakistan time, with no time or gender filter.', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-26T15:58:00Z') });
check('asked for all with no time filter, every Tuesday one is given (26 Oct: none given); 3pm New York is Wednesday in Pakistan',
  ['"Tuesday AA 1"', '"Tuesday AA 2"', '"Tuesday AA 3"', '"Tuesday AA 4"', '"Tuesday AA 5"'].map((n) => allAsk.includes(n)), [true, true, true, false, true]);
check('and told to give every pick, not one to three', [allAsk.includes('They asked for all of them. The page line comes first'), allAsk.includes('Offer two or three')], [true, false]);
check('asked for all, the page link opens the reply (Mariam, 5 Nov: the page is the whole list)', /Open your reply with this line, word for word: "All \d+ AA meetings for the next 7 days are here, in your own time: https:\/\/getaisponsor\.com\/meetings\?p=AA"/.test(allAsk), true);
check('and it may never say it is not holding more', allAsk.includes('never say the picks are all you have, that you are not holding more'), true);

group('asked for more after another question (Bilal\'s re-test, 26 Oct: "Anymore meetings tomorrow?" got "which program?")');
const tueAca = (i, hhmm, who) => ({
  id: `aca-${i}`, program: 'ACA', name: `Tuesday ACA ${i}`, days: [2], start: hhmm, zone: 'America/New_York',
  link: `https://zoom.us/j/6${String(i).padStart(9, '0')}`, passcode: null, access: 'open', who,
});
meetings._setData({ generatedAt: '2026-10-26T11:17:00Z', meetings: [tueAca(1, '09:00', 'women'), tueAca(2, '09:30', null), tueAca(3, '11:00', 'men')] });
const acaThread = {
  programField: 'DA, BDA, UA, AA, Al-Anon, NA, OA, GA, ACA, SLAA, WA', userZone: 'Asia/Karachi', now: at('2026-10-26T16:26:00Z'),
  lastUserMessage: 'Thanks. Separate question: how can I prepare for a presentation to my boss?',
  recentMessages: 'Thanks. Separate question: how can I prepare for a presentation to my boss?\nHappy to shift gears, Bilal. What\'s the presentation about?',
  earlierAsks: [
    'Please provide the specific official listing or meeting ID for this ACA meeting, showing its Monday start time, source timezone, and stated attendance restrictions. Also search the remaining dates through Sunday, 1 November, for other women’s ACA meetings.',
    'That ID comes from Zoom, not the ACA directory. Please provide the ACA listing URL or directory record number supporting the schedule and “open, women only” details.',
    'Thanks. Separate question: how can I prepare for a presentation to my boss?',
  ],
};
const anymore = meetings.buildMeetingsBlock({ ...acaThread, message: 'Anymore meetings tomorrow?' });
check('"Anymore meetings tomorrow?" stays with ACA, women\'s meetings first, and no men\'s one',
  [programsInBlock(anymore), anymore.includes('women\'s meetings first'), anymore.includes('"Tuesday ACA 1"'), anymore.includes('"Tuesday ACA 3"')],
  [['Adult Children of Alcoholics'], true, true, false]);
check('"the remaining dates through Sunday, 1 November" runs from today (26 Oct: read as Sunday alone)', [
  labels('Also search the remaining dates through Sunday, 1 November, for other women’s ACA meetings.'),
  labels('anything until Thursday?'),
  labels('from 28 October through 1 November').length,
], [
  ['Monday 26 October', 'Tuesday 27 October', 'Wednesday 28 October', 'Thursday 29 October', 'Friday 30 October', 'Saturday 31 October', 'Sunday 1 November'],
  ['Monday 26 October', 'Tuesday 27 October', 'Wednesday 28 October', 'Thursday 29 October'],
  5,
]);
const room = (i) => ({ ...tueAca(10 + i, `1${i}:00`, 'women'), link: 'https://zoom.us/j/5555555555', name: `Shared Room ${i}` });
const given = [room(1), room(2), room(3), ...[4, 5, 6, 7, 8].map((i) => ({ ...tueAca(20 + i, '08:00', 'women'), name: `Given ${i}` }))];
const givenText = given.map((m) => m.link).filter((l, i, a) => a.indexOf(l) === i).join('\n');
check('every meeting given is kept, not the first six (26 Oct: one room with three listings pushed three out)',
  meetings.alreadyGiven(givenText, { meetings: given }).length, 8);
check('and it is told outright to answer with ACA, not ask which program (26 Oct full replay: it still asked)',
  anymore.includes('they are carrying on with their earlier search, so these are Adult Children of Alcoholics meetings, women\'s first, as before. Answer with them, and do not ask which program'), true);
const womenGiven = meetings.buildMeetingsBlock({ ...acaThread, message: 'Anymore meetings tomorrow?', earlierChat: 'Tuesday 7am "Tuesday ACA 1" https://zoom.us/j/6000000001' });
check('no women-only one beyond the one already given: it is told to say so first (26 Oct replay: "more women\'s ACA" over mixed ones)',
  [womenGiven.includes('None of the meetings below is women-only, apart from any you already gave them'), anymore.includes('None of the meetings below is women-only')], [true, false]);
check('a program named now is not called carried over',
  meetings.buildMeetingsBlock({ ...acaThread, message: 'Any ACA meetings tomorrow?' }).includes('carrying on with their earlier search'), false);
const fresh26 = meetings.buildMeetingsBlock({ ...acaThread, message: 'Any meetings tomorrow?' });
check('without "more", the program stays but women\'s is not assumed', [programsInBlock(fresh26), fresh26.includes('women\'s meetings first')], [['Adult Children of Alcoholics'], false]);

group('clock changes and UTC offsets, worked out here (Bilal\'s re-test, 26 Oct: "US clocks fall back 2 November", UTC-7 for Los Angeles)');
meetings._setData({ generatedAt: '2026-10-26T11:17:00Z', meetings: [
  afg(6, 'AFG LGBTQA', [0], '08:00', 'America/Los_Angeles'),
  afg(7, 'Serenity Nite Live AFG', [6], '21:00', 'America/Chicago'),
  afg(8, 'Time to Reflect AFG', [0], '16:00', 'Africa/Johannesburg'),
] });
const dst = meetings.buildMeetingsBlock({ message: 'Find online Al Anon meetings for Sunday, 1 November 2026, at any time in Pakistan time. Show each meeting’s original date, time and timezone alongside its converted Pakistan date and time, accounting for any daylight saving change.', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-26T18:32:00Z') });
check('8am Los Angeles on 1 November is after the change: UTC-8, 9pm in Pakistan',
  dst.includes('- Sunday 1 November at 9pm | "AFG LGBTQA" | listed as Sunday 1 November, 8am America/Los_Angeles time (UTC-8)'), true);
check('9pm Chicago on Saturday 31 October is before it: UTC-5, 7am Sunday in Pakistan',
  dst.includes('- Sunday 1 November at 7am | "Serenity Nite Live AFG" | listed as Saturday 31 October, 9pm America/Chicago time (UTC-5)'), true);
check('the US change is given as 2am on Sunday 1 November, with both offsets',
  [dst.includes('America/Los_Angeles: clocks go back an hour at 2am on Sunday 1 November, from UTC-7 to UTC-8'),
    dst.includes('America/Chicago: clocks go back an hour at 2am on Sunday 1 November, from UTC-5 to UTC-6')], [true, true]);
check('no change named for a zone that has none, and where they are carries its offset',
  [/Africa\/Johannesburg: clocks/.test(dst), dst.includes('11:32pm (UTC+5)')], [false, true]);
check('and it is told never to work one out itself', dst.includes('Never work out a date, offset, clock change or time difference yourself'), true);
const dstNow = at('2026-10-26T18:34:00Z');
check('dates in talk about clocks are not days asked for ("fall back on November 1, not November 2", "November 2 is Monday")', [
  labels('Please recheck your daylight saving explanation. US clocks fall back on November 1, 2026, not November 2. For each of the four meetings, show the source calendar date.', dstNow),
  labels('November 2 is Monday, and 8 AM plus 12 hours equals 8 PM, not 9 PM.', dstNow),
  labels('Find online Al Anon meetings for Sunday, 1 November 2026, at any time in Pakistan time, accounting for any daylight saving change.', dstNow),
], [[], [], ['Sunday 1 November']]);
const dstFollow = meetings.buildMeetingsBlock({
  message: 'Please recheck your daylight saving explanation. US clocks fall back on November 1, 2026, not November 2. For each of the four meetings, show the source calendar date, local time, UTC offset at that exact time, and converted Pakistan date and time.',
  programField: '', userZone: 'Asia/Karachi', now: dstNow,
  lastUserMessage: 'Find online Al Anon meetings for Sunday, 1 November 2026, at any time in Pakistan time.',
  recentMessages: 'Find online Al Anon meetings for Sunday, 1 November 2026, at any time in Pakistan time.\nHere are some for Sunday 1 November.',
  earlierAsks: ['Find online Al Anon meetings for Sunday, 1 November 2026, at any time in Pakistan time.'],
});
check('a follow-up about "the four meetings" stays on Sunday 1 November', [dstFollow.includes('for Sunday 1 November,'), dstFollow.includes('Monday 2 November')], [true, false]);

group('"tomorrow" is from today, not from an old message (Bilal\'s re-test, 26 Oct: "tomorrow, Sunday 25 October")');
const tomorrow26 = meetings.buildMeetingsBlock({ message: 'Any online AA meetings tomorrow after 7 PM Pakistan time?', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-26T15:50:13Z'),
  earlierChat: 'Here\'s the honest limit first, Bilal: my list only reaches through tomorrow, Sunday 25 October.' });
check('their tomorrow is named, and the old ones are said to be another day',
  [tomorrow26.includes('so their tomorrow is Tuesday 27 October.'), tomorrow26.includes('in older messages in this chat meant another day')], [true, true]);
check('just before midnight there, tomorrow is still the next day there', meetings.buildMeetingsBlock({ message: 'AA meetings tomorrow?', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-26T18:59:00Z') }).includes('so their tomorrow is Tuesday 27 October.'), true);
check('and just after, it moves on', meetings.buildMeetingsBlock({ message: 'AA meetings tomorrow?', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-26T19:01:00Z') }).includes('so their tomorrow is Wednesday 28 October.'), true);

group('a meeting somebody says did not work (Mariam, 27 Oct)');
const deadRoom = { ...tueAca(40, '09:00', null), name: 'Dead Room ACA', link: 'https://zoom.us/j/6100000040', meetingId: '6100000040', sourceUpdated: '2026-10-01' };
const liveRoom = { ...tueAca(41, '09:30', null), name: 'Live Room ACA', link: 'https://zoom.us/j/6100000041', meetingId: '6100000041', sourceUpdated: '2026-10-01' };
const roomData = { generatedAt: '2026-10-26T11:17:00Z', meetings: [deadRoom, liveRoom] };
const said = meetings.meetingProblemsIn('Sorry about that, Bilal. Try this one instead.\n[[meeting-problem: https://zoom.us/j/6100000040 | invalid meeting ID]]', roomData);
check('the note is taken out and the meeting found', [said.clean, said.problems.map((p) => [p.name, p.program, p.what])],
  ['Sorry about that, Bilal. Try this one instead.', [['Dead Room ACA', 'ACA', 'invalid meeting ID']]]);
check('a link not on the list is taken out but not recorded', meetings.meetingProblemsIn('Ok. [[meeting-problem: https://zoom.us/j/999 | nobody there]]', roomData), { clean: 'Ok.', problems: [] });
check('found by its meeting ID too, typed with spaces', meetings.meetingProblemsIn('x [[meeting-problem: 610 000 0040]]', roomData).problems.map((p) => p.name), ['Dead Room ACA']);
const rep = [{ link: deadRoom.link, what: 'invalid meeting ID', at: '2026-10-27T10:00:00Z' }];
check('a reported meeting is hidden', [...meetings.hiddenFrom(rep, at('2026-10-27T12:00:00Z'), roomData).keys()], [deadRoom.link]);
check('it comes back once its listing is updated after the report',
  meetings.hiddenFrom(rep, at('2026-11-03T12:00:00Z'), { meetings: [{ ...deadRoom, sourceUpdated: '2026-10-30' }] }).size, 0);
check('and after 60 days', meetings.hiddenFrom(rep, at('2026-12-27T12:00:00Z'), roomData).size, 0);
meetings._setData(roomData);
const hiddenBlock = meetings.buildMeetingsBlock({ message: 'ACA meetings tomorrow?', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-26T16:00:00Z'),
  reported: meetings.hiddenFrom(rep, at('2026-10-27T12:00:00Z'), roomData) });
check('it is not offered, the other one is', [hiddenBlock.includes('"Dead Room ACA"'), hiddenBlock.includes('"Live Room ACA"')], [false, true]);
const askedAbout = meetings.buildMeetingsBlock({ message: 'did that one work for anyone?', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-26T16:00:00Z'),
  recentMessages: 'ACA meetings tomorrow?\nTry "Dead Room ACA" https://zoom.us/j/6100000040', lastUserMessage: 'ACA meetings tomorrow?',
  reported: meetings.hiddenFrom(rep, at('2026-10-27T12:00:00Z'), roomData) });
check('asked about after it was reported, the sponsor sees that and offers another', askedAbout.includes('"Dead Room ACA"') && askedAbout.includes('it did not work: offer another'), true);
check('and it is told how to report one', hiddenBlock.includes('[[meeting-problem: <that meeting\'s link, or for a phone meeting its number and access code, exactly as written here> | <what happened, in a few words> | <the right link, passcode, day or time, copied exactly as they wrote it>]]'), true);

group('a person checks a reported meeting, and people are asked to tell us (Matt, 30 Oct)');
check('every reply with meetings ends by asking them to tell us about a dead one', hiddenBlock.includes(`- Whenever you give them meetings, end that reply with this line, word for word: "If a link doesn't work, tell me and I'll find you another one."`), true);
const withFix = meetings.meetingProblemsIn('Thank you. [[meeting-problem: https://zoom.us/j/6100000040 | moved to a new room | https://zoom.us/j/6100000099 passcode 555]]', roomData);
check('the right details they gave are kept, and the note taken out', [withFix.clean, withFix.problems.map((p) => [p.what, p.fix])],
  ['Thank you.', [['moved to a new room', 'https://zoom.us/j/6100000099 passcode 555']]]);
check('without them, there is no third part', said.problems[0].fix, null);
const checkAt = (verdict, iso, extra = {}) => new Map([[deadRoom.link, { link: deadRoom.link, verdict, at: iso, ...extra }]]);
check('checked and working: offered again', meetings.hiddenFrom(rep, at('2026-10-28T12:00:00Z'), roomData, checkAt('works', '2026-10-28T09:00:00Z')).size, 0);
check('checked and stopped: still hidden after 60 days',
  [...meetings.hiddenFrom(rep, at('2026-12-27T12:00:00Z'), roomData, checkAt('gone', '2026-10-28T09:00:00Z')).keys()], [deadRoom.link]);
check('until its directory updates the listing after the check',
  meetings.hiddenFrom(rep, at('2026-12-27T12:00:00Z'), { meetings: [{ ...deadRoom, sourceUpdated: '2026-11-15' }] }, checkAt('gone', '2026-10-28T09:00:00Z')).size, 0);
check('a new report after a check hides it again while it waits',
  [...meetings.hiddenFrom([{ link: deadRoom.link, what: 'nobody there', at: '2026-11-02T10:00:00Z' }, ...rep], at('2026-11-02T12:00:00Z'), roomData, checkAt('works', '2026-10-28T09:00:00Z')).keys()], [deadRoom.link]);
meetings.setChecks([{ link: deadRoom.link, verdict: 'fixed', newLink: 'https://zoom.us/j/6100000099', passcode: '555', at: '2026-10-28T09:00:00Z' }]);
const fixedRoom = meetings.load().meetings.find((m) => m.name === 'Dead Room ACA');
check('checked with new details: offered with them', [fixedRoom.link, fixedRoom.passcode, fixedRoom.meetingId, meetings.listedLink(fixedRoom)],
  ['https://zoom.us/j/6100000099', '555', '6100000099', deadRoom.link]);
check('and not hidden', meetings.hiddenFrom(rep, at('2026-10-28T12:00:00Z')).size, 0);
const fixedBlock = meetings.buildMeetingsBlock({ message: 'ACA meetings tomorrow?', programField: '', userZone: 'Asia/Karachi', now: at('2026-10-26T16:00:00Z'), reported: meetings.hiddenFrom(rep, at('2026-10-28T12:00:00Z')) });
check('the sponsor gives the new link and passcode, never the old link', [fixedBlock.includes('https://zoom.us/j/6100000099 | passcode 555'), fixedBlock.includes('https://zoom.us/j/6100000040')], [true, false]);
check('reported again on its new link, it is recorded under its listing',
  meetings.meetingProblemsIn('x [[meeting-problem: https://zoom.us/j/6100000099 | gone again]]').problems.map((p) => p.link), [deadRoom.link]);
check('a meeting given with its old link is still known', meetings.alreadyGiven('Try https://zoom.us/j/6100000040', meetings.load()).map((m) => m.name), ['Dead Room ACA']);
check('once the directory updates its listing, its copy wins again', (() => {
  meetings._setData({ ...roomData, meetings: [{ ...deadRoom, sourceUpdated: '2026-11-15' }, liveRoom] });
  return meetings.load().meetings[0].link;
})(), deadRoom.link);
meetings.setChecks([]);
meetings._setData(roomData);

group('30 Oct: where they are, the page with the rest, phone meetings');
const PHONE_SAT = {
  id: 'da-934', program: 'DA', name: 'Currency of Hope', days: [2], start: '22:00', end: '23:00', zone: 'America/New_York',
  link: 'tel:+16054688726,,1760444#', meetingId: '1760444', passcode: null, access: 'closed',
  phone: { number: '+1 605-468-8726', code: '1760444#' }, source: 'https://www.debtorsanonymous.org/meeting-search-detail/?mid=3140',
};
const NO_PASS = { ...NY_TUESDAY, id: 'da-9', name: 'Morning Clarity', start: '13:00', link: 'https://zoom.us/j/85732880109', passcode: null, passcodeListed: false };
meetings._setData({ generatedAt: '2026-10-19T05:00:00Z', meetings: [NY_TUESDAY, PHONE_SAT, NO_PASS] });
const guessed = meetings.buildMeetingsBlock({ message: 'Any DA meetings?', programField: 'DA', userZone: 'America/Los_Angeles', zoneCheckDue: true, now: tueNoonUtc });
check('a guessed zone is named for the times', guessed.includes('Write each time in your reply with its zone, Pacific Time'), true);
check('and, when due, it asks where they are, as a statement', [meetings.asksWhereTheyAre(guessed), guessed.includes('as a statement and not a question')], [true, true]);
check('not due: the zone is still named, but nothing is asked',
  meetings.asksWhereTheyAre(meetings.buildMeetingsBlock({ message: 'Any DA meetings?', programField: 'DA', userZone: 'America/Los_Angeles', zoneCheckDue: false, now: tueNoonUtc })), false);
const toldBlock = meetings.buildMeetingsBlock({ message: 'Any DA meetings?', programField: 'DA', userZone: 'America/New_York', zoneTold: true, zoneCheckDue: true, now: tueNoonUtc });
check('a zone they told us: neither line', [toldBlock.includes('only a guess'), meetings.asksWhereTheyAre(toldBlock)], [false, false]);
check('the page with every meeting, for the programs shown', guessed.includes('https://getaisponsor.com/meetings?p=DA'), true);
check('two or three, the soonest included, never "nothing left tonight"',
  [guessed.includes('Offer two or three'), guessed.includes('always include the soonest one here that fits them'), guessed.includes('Never say there is nothing left tonight')], [true, true, true]);
check('a phone meeting is a number and a code, never its tel: link',
  [guessed.includes('by phone: call +1 605-468-8726, access code 1760444#'), guessed.includes('tel:+1605')], [true, false]);
check('no passcode listed is said, with who to ask', guessed.includes('no passcode listed: if it asks for one, its source listing shows who to contact'), true);
check('naming the access code later finds the phone meeting', meetings.alreadyGiven('the one with code 1760444#', { meetings: [PHONE_SAT] }).map((m) => m.id), ['da-934']);
check('"null" in a message matches no meeting', meetings.alreadyGiven('null', { meetings: [{ ...NY_TUESDAY, link: null, meetingId: null }] }).length, 0);
check('the example asking for a program names none', /Just say UA/.test(guessed), false);

group('DA intergroup lists and rooms that still exist (5 Nov)');
const launchPage = (bytes) => `<script>window.launchBase64 = "${Buffer.from(bytes).toString('base64')}";</script>`;
check('a Zoom page with the room\'s own dial-in line shows the room', refresh.zoomPageShowsRoom(launchPage('\x08zoom.us+19292056099,81786159844#B'), '81786159844'), true);
check('one without it, or with another room\'s, does not', [
  refresh.zoomPageShowsRoom(launchPage('\x08zoom.us https://app.zoom.us/wc?mn=11111111111'), '11111111111'),
  refresh.zoomPageShowsRoom(launchPage('+19292056099,81786159844#B'), '81786159845'),
  refresh.zoomPageShowsRoom('<html>no launch data</html>', '81786159844'),
], [false, false, false]);
check('only an old listing can be kept by its room', [
  refresh.ONLY_OLD.test('listing last updated 2023-04-01'), refresh.ONLY_OLD.test('listing has no last-updated date'),
  refresh.ONLY_OLD.test('listing says to ask someone for the link or password'), refresh.ONLY_OLD.test('language is Spanish'),
], [true, true, false, false]);
check('only the 11-digit room of a scheduled meeting can vouch for an old listing', ['81786159844', '5823259345', '937785265', ''].map((x) => refresh.SCHEDULED_ROOM.test(x)), [true, false, false, false]);
check('DA or BDA from an intergroup title', [
  'BDA Kenya Express Group (Online)', 'Business Debtors Anonymous: Dublin', '12 x 12 DA/BDA', 'Daily Morning Prayer and Meditation',
  'Spiritual and Profitable B.D.A.', 'Hope for Prosperity D.A. Ottawa', 'Debtors Anonymous: Frome (Online)',
].map(refresh.daOrBda), ['BDA', 'BDA', 'DA', 'DA', 'BDA', 'DA', 'DA']);

const NOV5 = new Date('2026-11-05T17:00:00Z');
const ukEvent = (id, date, extra = {}) => ({
  id, title: 'Debtors Anonymous: Frome (Online)', start_date: `${date} 18:00:00`, end_date: `${date} 19:00:00`,
  timezone: 'Europe/London', modified: '2026-09-01 10:00:00', url: `https://debtorsanonymous.org.uk/meeting/frome/${date}/`,
  categories: [{ name: 'Online Meetings' }],
  description: '<p><a href="https://us02web.zoom.us/j/83716885804?pwd=abcDEF123">JOIN ZOOM MEETING</a></p>', ...extra,
});
const ukRej = [];
const uk = refresh.daUkMeetings([
  ukEvent(1, '2026-11-05'), ukEvent(2, '2026-11-12'),
  ukEvent(3, '2026-11-06', { title: 'Once Only DA (Online)', description: '<a href="https://zoom.us/j/9999999999">Zoom</a> Passcode: 123456' }),
  ukEvent(4, '2026-11-07', { title: 'Public Information (PI) Meeting', categories: [{ name: 'Service Meetings' }, { name: 'Online Meetings' }] }),
  ukEvent(5, '2026-11-08', { title: 'BDA Dublin', description: 'JOIN ZOOM https://zoom.us/j/361318544 Please email debtorsanonymousireland@gmail.com for the password' }),
  ukEvent(6, '2026-11-09', { title: 'Brighton DA in person meeting', categories: [{ name: 'Meetings outside London' }] }),
  ukEvent(7, '2026-11-10', { title: 'Old Room DA (Online)', modified: '2019-03-01 10:00:00', description: 'https://zoom.us/j/84444444444?pwd=x1' }),
  ukEvent(8, '2026-11-17', { title: 'Old Room DA (Online)', modified: '2019-03-01 10:00:00', description: 'https://zoom.us/j/84444444444?pwd=x1' }),
], NOV5, ukRej);
const frome = uk.find((m) => m.meetingId === '83716885804');
check('a UK online meeting seen on the same weekday both weeks is kept, in its own zone',
  frome && [frome.program, frome.name, frome.days, frome.start, frome.end, frome.zone, frome.link, frome.passcode, frome.source],
  ['DA', 'Debtors Anonymous: Frome', [4], '18:00', '19:00', 'Europe/London', 'https://us02web.zoom.us/j/83716885804?pwd=abcDEF123', null,
    'https://debtorsanonymous.org.uk/meeting/frome/']);
check('one seen once is not weekly; service, email-for-password and in-person ones are left out',
  [uk.some((m) => /Once Only/.test(m.name)), ukRej.map((r) => r[2]).sort()],
  [false, ['listing says to ask someone for the link or password', 'not weekly', 'service meeting']]);
const oldRoom = uk.find((m) => m.meetingId === '84444444444');
check('an old UK listing is kept only for the room check', oldRoom && oldRoom.old, 'listing last updated 2019-03-01');

const caRej = [];
const ca = refresh.daCanadaMeetings([
  { id: 1, name: 'Oakville D.A. (#12516)', day: 4, time: '19:30', end_time: '21:00', timezone: 'America/Toronto', types: ['CDA', 'EN', 'ONL'],
    conference_url: 'https://zoom.us/j/85081807697', conference_url_notes: 'Meeting ID: 850 8180 7697 Passkey: 919458', updated: '2026-03-01 10:00:00', url: 'https://www.debtorsanonymous.ca/meetings/oakville/' },
  { id: 2, name: 'Nouveau Départ D.A. Montréal', day: 2, time: '19:30', timezone: 'America/Toronto', types: ['CDA', 'FR', 'ONL'],
    conference_url: 'https://zoom.us/j/9088075201', updated: '2026-07-10 10:00:00' },
  { id: 3, name: 'Sunday Morning (in person)', day: 0, time: '11:30', timezone: 'America/Toronto', types: ['CDA', 'EN'], updated: '2026-03-17 10:00:00' },
], NOV5, caRej);
check('a Canadian English online meeting is kept, its passkey read as the passcode',
  ca.map((m) => [m.program, m.name, m.days, m.start, m.zone, m.passcode, m.meetingId]),
  [['DA', 'Oakville D.A.', [4], '19:30', 'America/Toronto', '919458', '85081807697']]);
check('a French one is left out, an in-person one is not ours to hold', caRej.map((r) => r[2]), ['language is French']);

const listedRoom = { id: 'da-1', program: 'DA', meetingId: '9132027299', days: [2], start: '13:00', zone: 'Africa/Nairobi' };
const dupRej = [];
const notDup = refresh.notAlreadyListed([
  { id: 'dauk-a', program: 'DA', meetingId: '9132027299', days: [2], start: '10:00', zone: 'Europe/London' }, // 13:00 Nairobi = 10:00 London in November
  { id: 'dauk-b', program: 'BDA', meetingId: '9132027299', days: [5], start: '07:30', zone: 'Europe/London' }, // same room, another meeting
  { id: 'dauk-c', program: 'DA', meetingId: '5823259345', days: [6], start: '11:00', zone: 'Europe/London' },
], [listedRoom], NOV5, dupRej);
check('the same room at the same moment is one meeting; the same room at another time is another', [notDup.map((m) => m.id), dupRej.map((r) => r[1])],
  [['dauk-b', 'dauk-c'], ['dauk-a']]);

group('no passcode listed, in every program (5 Nov)');
const npAA = refresh.markNoPasscode({ program: 'AA', link: 'https://zoom.us/j/81111111111', passcode: null });
const npAlAnon = refresh.markNoPasscode({ program: 'Al-Anon', link: 'https://zoom.us/j/82222222222', passcode: '' });
check('a Zoom meeting with no passcode anywhere is kept and says so', [npAA.passcodeListed, npAlAnon.passcodeListed, npAlAnon.passcode], [false, false, null]);
check('one with a pwd in its link, a passcode, or a phone line is left as it is', [
  refresh.markNoPasscode({ link: 'https://zoom.us/j/83333333333?pwd=abc', passcode: null }).passcodeListed,
  refresh.markNoPasscode({ link: 'https://zoom.us/j/84444444444', passcode: '1234' }).passcodeListed,
  refresh.markNoPasscode({ link: 'tel:+16055550100,,123#', phone: { number: '+1 605-555-0100', code: '123#' } }).passcodeListed,
], [undefined, undefined, undefined]);

group('show them there are plenty: today, tomorrow, the week (5 Nov)');
const plentyNow = at('2026-11-05T17:00:00Z'); // Thursday noon in New York
const pl = meetings.plentyCounts([
  { start: '18:00', days: [0, 1, 2, 3, 4, 5, 6], zone: 'America/New_York' }, // every evening
  { start: '09:00', days: [5], zone: 'America/New_York' },                   // Friday morning
  { start: '08:00', days: [4], zone: 'America/New_York' },                   // Thursday morning, gone for today
], 'America/New_York', plentyNow);
check('counted in their own time: still to start today, tomorrow, next 7 days', [pl.today, pl.tomorrow, pl.week], [1, 2, 9]);
check('the example line leaves out a zero and names the program once', [
  meetings.plentyExample({ p: 'DA', today: 6, tomorrow: 14, week: 95 }),
  meetings.plentyExample({ p: 'DA', today: 0, tomorrow: 14, week: 95 }),
  meetings.plentyExample({ p: 'BDA', today: 0, tomorrow: 0, week: 12 }),
], ['There are 6 DA meetings still to come today, 14 tomorrow and 95 over the next 7 days',
  'There are 14 DA meetings tomorrow and 95 over the next 7 days',
  'There are 12 BDA meetings over the next 7 days']);
check('one meeting reads as one', [
  meetings.plentyExample({ p: 'BDA', today: 1, tomorrow: 3, week: 9 }),
  meetings.plentyExample({ p: 'WA', today: 0, tomorrow: 0, week: 1 }),
], ['There is 1 BDA meeting still to come today, 3 tomorrow and 9 over the next 7 days', 'There is 1 WA meeting over the next 7 days']);

group('several days, two a day, and the total across programs (5 Nov)');
/* Run on the real list, not the sample left over from the tests above.
   The sample is dated 19 Oct, so once the real list was 21 days newer the
   sample counted as out of date, these three checks failed, and the Monday
   9 Nov refresh never saved its new list. */
meetings._setData(null);
const weekAsk = meetings.buildMeetingsBlock({ message: 'Give me the DA meetings for next week', programField: 'DA', userZone: 'Europe/Berlin', now: Date.parse(require('fs').existsSync(path.resolve(__dirname, 'meetings-data.json')) ? JSON.parse(require('fs').readFileSync(path.resolve(__dirname, 'meetings-data.json'), 'utf8')).generatedAt : '2026-11-05T19:00:00Z') });
check('a week ask is answered day by day, never stopping after two or three days', weekAsk.includes('They asked about several days. Answer day by day'), true);
check('and it never corrects itself inside a reply', weekAsk.includes('Never correct yourself inside it ("wait"'), true);
check('every meetings block carries the total across programs', /In all you hold [\d,]+ online meetings a week across \d+ programs \(/.test(weekAsk), true);

/* 23 Nov to 7 Dec 2026: one meeting with no way in failed the check below and
   the whole weekly list was thrown away three weeks running. The run now
   leaves such a meeting out itself, by the same rule, and keeps the rest. */
group('one meeting with no way in is left out, never the whole list (12 Dec)');
{
  const zoom = { id: 'aa-1', program: 'AA', name: 'Good Zoom', link: 'https://us02web.zoom.us/j/12345678901?pwd=abc.1' };
  const plainZoom = { id: 'na-1', program: 'NA', name: 'Plain Zoom', link: 'https://zoom.us/j/123456789' };
  const phoneMtg = { id: 'da-p', program: 'DA', name: 'Phone', phone: { number: '+16465588656' }, link: 'tel:+16465588656,,123456789#' };
  const otherPlatform = { id: 'da-o', program: 'DA', name: 'Meet', platform: 'Google Meet', link: 'https://meet.google.com/abc-defg-hij' };
  const extraParam = { id: 'oa-1', program: 'OA', name: 'Extra', link: 'https://zoom.us/j/12345678901?pwd=abc&uname=x' };
  const personalRoom = { id: 'oa-2', program: 'OA', name: 'Personal', link: 'https://zoom.us/my/someroom' };
  const twelveDigits = { id: 'aa-2', program: 'AA', name: 'Long', link: 'https://zoom.us/j/123456789012' };
  const noLink = { id: 'ua-1', program: 'UA', name: 'Nothing', link: '' };
  const badPhone = { id: 'da-b', program: 'DA', name: 'Bad phone', phone: { number: '646 558 8656' }, link: 'tel:6465588656' };
  const httpPlatform = { id: 'da-h', program: 'DA', name: 'Plain http', platform: 'Other', link: 'http://example.org/room' };
  const good = [zoom, plainZoom, phoneMtg, otherPlatform];
  const bad = [extraParam, personalRoom, twelveDigits, noLink, badPhone, httpPlatform];
  check('every kind of good way in is kept', good.map(refresh.hasWayIn), [true, true, true, true]);
  check('links that cannot be opened as given are not', bad.map(refresh.hasWayIn), [false, false, false, false, false, false]);
  const rejected = [];
  const log = console.log; const said = []; console.log = (s) => said.push(String(s));
  const kept = refresh.dropNoWayIn([...good, ...bad], rejected);
  console.log = log;
  check('the good ones are all kept, in order', kept.map((m) => m.id), good.map((m) => m.id));
  check('each one left out is recorded with its program and id', rejected.map(([p, id]) => `${p}:${id}`), bad.map((m) => `${m.program}:${m.id}`));
  check('and named on the run as a yellow warning', said.filter((s) => s.startsWith('::warning::')).length, bad.length);
  check('the run uses it before writing the file', /const meetings = dropNoWayIn\(assembled\.meetings, rejected\);[\s\S]*fs\.writeFileSync\(OUT/.test(require('fs').readFileSync(path.resolve(__dirname, 'meetings-refresh.js'), 'utf8')), true);
  check('it matches the rule the real list is held to below, case by case',
    [...good, ...bad].map((m) => refresh.hasWayIn(m) === (m.phone ? /^\+\d/.test(m.phone.number) && /^tel:\+\d+,,/.test(m.link)
      : m.platform ? /^https:\/\//.test(m.link) : /^https:\/\/([a-z0-9]+\.)?zoom\.us\/j\/\d{9,11}(\?pwd=[A-Za-z0-9._-]+)?$/.test(m.link))).every(Boolean), true);
}

group('a meeting right now: ones already on count, and a promise is never sent instead (14 Dec)');
{
  // The real asks, word for word (30 Nov, 3 Dec), and talk that only mentions a meeting.
  check('"happening right now ... already started" is a right-now ask',
    meetings.asksForNow("I'm looking for a zoom meeting happening right now at 5pm eastern and I don't care if it's already started"), true);
  check('"a meeting of any fellowship right now?" is too', meetings.asksForNow('Is there a meeting of any fellowship right now?'), true);
  check('"a DA or SLAA meeting right now?" is too', meetings.asksForNow('Can u tell me of a DA or SLAA meeting right now?'), true);
  check('"right now I\'m struggling, I went to a meeting" is not a request', meetings.asksForNow("Right now I'm struggling. I went to a meeting yesterday."), false);
  check('a meeting tomorrow is not a right-now ask', meetings.asksForNow('can you find me a DA meeting tomorrow?'), false);
  check('askIn carries it', meetings.askIn('any WA meeting on now?').now, true);

  // WA_DAILY: every day 18:00 London. 18:20 London on Tue 20 Oct (BST) = 17:20 UTC.
  meetings._setData(fresh('2026-10-20T08:00:00Z'));
  const twenty = at('2026-10-20T17:20:00Z');
  const nowBlock = meetings.buildMeetingsBlock({ message: 'is there a WA meeting on right now? I can join late', programField: 'WA', userZone: 'Europe/London', now: twenty });
  check('asked for now, the one that began 20 minutes ago is offered', nowBlock.includes('started 20 minutes ago'), true);
  check('with the line telling it to give the soonest now, not later', nowBlock.includes(meetings.NOW_LINE), true);
  const plainBlock = meetings.buildMeetingsBlock({ message: 'can you find me a WA meeting', programField: 'WA', userZone: 'Europe/London', now: twenty });
  check('asked plainly, a meeting 20 minutes in is not offered (as before)', plainBlock.includes('started 20 minutes ago'), false);
  check('and the right-now line is not there', plainBlock.includes(meetings.NOW_LINE), false);
  const late = meetings.buildMeetingsBlock({ message: 'is there a WA meeting on right now?', programField: 'WA', userZone: 'Europe/London', now: at('2026-10-20T17:50:00Z') });
  check('50 minutes in is too late to offer as on now', late.includes('started 50 minutes ago'), false);
  const noZone = meetings.buildMeetingsBlock({ message: 'is there a WA meeting on right now?', programField: 'WA', userZone: null, now: twenty });
  check('without their time zone it is still offered, once', (noZone.match(/started 20 minutes ago/g) || []).length, 1);

  // The 3 Dec replies, word for word: promises, no link.
  const promised = [
    'Let me grab one on now. The nearest live ones I\'m holding run later this morning, nothing of mine is on right at 6:45. Want the next one up, with the link?',
    'You\'re welcome, SG. Want me to send you the next one up this morning, with the link?',
    'Let me find you the next one and I\'ll drop the link right here.',
  ];
  check('each 3 Dec reply is caught as a promise instead of a meeting', promised.map(meetings.promisesInsteadOfGiving), [true, true, true]);
  check('a reply that gives a meeting is not', meetings.promisesInsteadOfGiving('Here is one: https://zoom.us/j/98765432100?pwd=xyz, starting in 10 minutes.'), false);
  check('a phone meeting given is not either', meetings.promisesInsteadOfGiving("Let me know how it goes. It's by phone: call +16465588656, access code 123."), false);
  check('"let me know how the meeting goes" is not a promise of a link', meetings.promisesInsteadOfGiving('Let me know how the meeting goes tonight.'), false);

  const fixed = meetings.givingNotPromising(promised[2] + ' Walking in late is fine.', nowBlock);
  check('the promise is replaced by the real meeting, link included', fixed.includes('https://zoom.us/j/98765432100?pwd=xyz') && fixed.includes('"Underscheduling"'), true);
  check('and the promise itself is gone', /drop the link/.test(fixed), false);
  check('what else it said stays', fixed.startsWith('Walking in late is fine.'), true);
  check('it says the one on now started 20 minutes ago', fixed.includes('started 20 minutes ago'), true);
  check('nothing to give: no change', meetings.givingNotPromising(promised[2], '## RECOVERY MEETINGS\nnothing here'), null);
  check('the fallback copies only what the block holds', meetings.fallbackFromBlock(nowBlock).split('\n').filter((l) => /https?:/.test(l)).every((l) => nowBlock.includes(l.split(',')[0].split(' (')[0])), true);
}

group('a friend who wants a sponsor too: the sign-up page, or the plain truth (14 Dec)');
{
  const invite = require(path.resolve(__dirname, 'invite.js'));
  const us = invite.buildInviteBlock('wa-+12035550123');
  check('a member gets the sign-up page to pass on', us.includes('https://getaisponsor.com/ai-sponsor-registration.html'), true);
  check('given only when asked', us.includes('When, and only when, they ask'), true);
  check('and never pushed', us.includes('Never bring this up yourself'), true);
  const ke = invite.buildInviteBlock('wa-+254700000000');
  check('a member in Kenya is told plainly it is not open there yet', ke.includes('not taking new people from Kenya yet'), true);
  check('a web member (no number) gets the page', invite.buildInviteBlock('reg-1234').includes('Give them that link'), true);
  check('the server gives it to the sponsor on every reply', /systemBlocks\.push\(\{ type: 'text', text: invite\.buildInviteBlock\(userId\) \}\)/.test(require('fs').readFileSync(path.resolve(__dirname, 'server.js'), 'utf8')), true);
  check('no dashes in what it tells members', /[—–]/.test(us + ke), false);
}

group('the real list, as written');
const real = JSON.parse(require('fs').readFileSync(path.resolve(__dirname, 'meetings-data.json'), 'utf8'));
const ids = new Set(real.meetings.map((m) => m.id));
check('every meeting id is unique', ids.size, real.meetings.length);
/* Since 30 Oct a DA or BDA meeting can be a phone meeting, on another
   platform, or have no passcode listed (Mariam's call). Each kind still has
   one plain way in, and the other programs are unchanged: Zoom only, with a
   passcode or a pwd in the link. */
const isZoom = (l) => /^https:\/\/([a-z0-9]+\.)?zoom\.us\/j\/\d{9,11}(\?pwd=[A-Za-z0-9._-]+)?$/.test(l);
check('every meeting has one way in: a Zoom link, another platform\'s link, or a phone number and code',
  real.meetings.filter((m) => !(m.phone ? /^\+\d/.test(m.phone.number) && /^tel:\+\d+,,/.test(m.link)
    : m.platform ? /^https:\/\//.test(m.link) : isZoom(m.link))).length, 0);
check('only DA and BDA have phone meetings or other platforms',
  real.meetings.filter((m) => (m.phone || m.platform) && !['DA', 'BDA'].includes(m.program)).length, 0);
check('a meeting says no passcode is listed only when it really has none',
  real.meetings.filter((m) => m.passcodeListed === false && (m.passcode || /[?&]pwd=/.test(m.link) || m.phone)).length, 0);
check('every video meeting can be opened, or says no passcode is listed',
  real.meetings.filter((m) => !m.phone && !/pwd=/.test(m.link) && !m.passcode && m.passcodeListed !== false).length, 0);
const realZone = (z) => { try { new Intl.DateTimeFormat('en', { timeZone: z }); return true; } catch { return false; } };
check('every meeting has a day, time and real zone',
  real.meetings.filter((m) => !m.days.length || m.days.some((d) => d < 0 || d > 6) || !/^\d{2}:\d{2}$/.test(m.start) || !realZone(m.zone)).length, 0);
check('no teen meetings', real.meetings.filter((m) => /\bteens?\b|alateen/i.test(m.name)).length, 0);
check('no backslashes or markup left in names', real.meetings.filter((m) => /[\\<>]|&amp;|&quot;|&#\d/.test(m.name)).length, 0);

group('Bilal\'s retest, 3 Nov: a count says what it covers');
check('the window count names its hours and zone', nyAsk.includes('fit what they asked, counting only those starting after 10am and before 3pm, America/New_York time, by day: Tuesday 27 October: 2 fit, 2 of them shown below.'), true);
check('and it is told a count it gave is never a slip from another day', nyAsk.includes('never call it a slip or a mistake, and never say it came from another day'), true);
check('windows in words', [
  meetings.windowWords(meetings.timeWindowIn('strictly after 9am and strictly before noon New York time')),
  meetings.windowWords(meetings.timeWindowIn('until 3pm')),
  meetings.windowWords(meetings.timeWindowIn('anything from 10am')),
  meetings.windowWords(meetings.timeWindowIn('at any time')),
], ['after 9am and before 12pm', 'from 6am and up to and including 3pm', 'from 10am and until midnight', 'at any hour']);

group('Bilal\'s retest, 3 Nov: "which program?" when it already knew');
check('the questions it asked are caught', [
  "Tomorrow's Wednesday 4 November for you, Bilal. Which program, AA, ACA, DA, BDA, UA or Al-Anon? Tell me which and I'll pull what's on for that day.",
  "Tomorrow's Wednesday 4 November for you, Bilal. Which program this time, Al-Anon again or another?",
  "Tomorrow's Wednesday 4 November, Bilal. Al-Anon again, or a different program this time?",
  "Tomorrow's Wednesday 4 November for you, Bilal. Which program this time? Al-Anon, like we've been doing, or something else?",
  "Tomorrow's Wednesday 4 November, Bilal, and you were searching women's ACA before we got sidetracked. Want me to stay with ACA, or switch?",
  'Want me to pull some Al-Anon meetings for tomorrow?',
].map(meetings.asksForProgram), [true, true, true, true, true, true]);
check('a question about something else is not', [
  "One tip, Bilal: open with your main point first. What's the presentation on?",
  'Here are three Al-Anon meetings for Wednesday. If one has ended or a detail is wrong, just tell me here so we can fix it.',
  'Your program sounds like it is really helping. How are you sleeping?',
].map(meetings.asksForProgram), [false, false, false]);

check('only an ask for more meetings gets a "which program?" reply written again', [
  'Anymore meetings tomorrow?', 'Any more meetings tomorrow?', 'any more meetings', 'more meetings please',
  'I went to another meeting today', 'I went to the AA meeting last night', 'The meeting was great, thanks again',
].map(meetings.asksForMoreMeetings), [true, true, true, true, false, false, false]);

group('Bilal\'s retest, 3 Nov: a clock-change date that is not the real one');
const nov3 = at('2026-11-03T14:33:00Z');
const fixClock = (t, now = nov3) => meetings.fixClockDates(t, now).text;
check('his live reply: US "on 2 November" becomes 1 November, London and Dublin on 25 October are left alone',
  fixClock('Note the clocks: US fell back to standard time on 2 November, so LA is UTC-8 and New York UTC-5 here. London and Dublin shift on 25 October, so both are at UTC+0 by this date.'),
  'Note the clocks: US fell back to standard time on 1 November, so LA is UTC-8 and New York UTC-5 here. London and Dublin shift on 25 October, so both are at UTC+0 by this date.');
check('replays: the weekday is put right too, and the meeting date after it is left alone', [
  fixClock("One note on the US clocks: they fall back on Sunday 2 November, so by 7 November the US-listed times are already on standard time, which I've used above."),
  fixClock('Note on the US clocks: they fall back 2am Sunday 2 November, so by the 7th the US is on standard time.'),
  fixClock('US clocks changed on November 2nd.'),
], [
  "One note on the US clocks: they fall back on Sunday 1 November, so by 7 November the US-listed times are already on standard time, which I've used above.",
  'Note on the US clocks: they fall back 2am Sunday 1 November, so by the 7th the US is on standard time.',
  'US clocks changed on November 1.',
]);
check('a right date, a date not about clocks, and one far from any change are left as written', [
  fixClock('Note on the clocks: US fell back 1 November, so the 7th is on standard time, UK and Ireland already shifted 25 October.'),
  fixClock('Your sponsor changed on 2 November, and the clocks here are fine.'),
  fixClock('Your home group changed on 2 November.'),
  fixClock('Clocks change on 20 July there.'),
], [
  'Note on the clocks: US fell back 1 November, so the 7th is on standard time, UK and Ireland already shifted 25 October.',
  'Your sponsor changed on 2 November, and the clocks here are fine.',
  'Your home group changed on 2 November.',
  'Clocks change on 20 July there.',
]);
check('spring too: US clocks in 2027 go forward on Sunday 14 March, not the 7th',
  fixClock('US clocks spring forward on Sunday 7 March.', at('2027-03-01T12:00:00Z')), 'US clocks spring forward on Sunday 14 March.');
check('and it says what it changed', meetings.fixClockDates('US fell back to standard time on 2 November.', nov3).fixed, [{ said: '2 November', now: '1 November' }]);

group('the program, the way people actually type it (1 and 4 Nov)');
check("\"debtor's anonymous\", curly apostrophe, is DA", meetings.programsIn('Looking for a debtor’s anonymous meeting'), ['DA']);
check("\"business debtor's anonymous\" is BDA and not DA too", meetings.programsIn("business debtor's anonymous meeting"), ['BDA']);
check("\"overeater's anonymous\" and \"sex & love addicts anonymous\"", [meetings.programsIn("overeater's anonymous"), meetings.programsIn('sex & love addicts anonymous')], [['OA'], ['SLAA']]);
check('"o a" and "O.A." count inside meeting talk', [
  meetings.programsIn('any o a meeting on tonight, maybe one for anorexia', { loose: true }),
  meetings.programsIn('any O.A. meetings?', { loose: true }),
], [['OA'], ['OA']]);
check('but ordinary words are not programs', [
  meetings.programsIn('I have a data meeting', { loose: true }),
  meetings.programsIn('so a cat', { loose: true }),
  meetings.programsIn('any o a meeting on tonight', { loose: false }),
], [[], [], []]);

group('a meeting link the sponsor was never given is caught (4 Nov: three made-up OA links)');
meetings._setData({ generatedAt: new Date().toISOString(), meetings: [NY_TUESDAY] });
const invented = (reply, o) => meetings.inventedLinks(reply, o);
check('a link from our list passes, even with the passcode in the url',
  invented('Tuesday Visions https://us02web.zoom.us/j/12345678901?pwd=abc passcode: 512788'), []);
check('the same meeting on another zoom subdomain passes (the meeting number is what counts)',
  invented('https://zoom.us/j/12345678901.'), []);
check('a made-up zoom link is caught',
  invented('OA Recovery from Restricting (open) 7:30pm https://us02web.zoom.us/j/88016322790 passcode: recovery'), ['https://us02web.zoom.us/j/88016322790']);
check('a link in what it was handed for this reply passes',
  invented('try https://zoom.us/j/99999999999', { given: '- "X" | https://zoom.us/j/99999999999' }), []);
check('a link the person sent themselves passes',
  invented('Is it this one? https://us06web.zoom.us/j/55555555555', { theirWords: ['my group moved to https://us06web.zoom.us/j/55555555555'] }), []);
check('google meet and teams links are checked too',
  invented('https://meet.google.com/abc-defg-hij and https://teams.microsoft.com/l/meetup-join/xyz'), ['https://meet.google.com/abc-defg-hij', 'https://teams.microsoft.com/l/meetup-join/xyz']);
check('official finders and other websites are left alone',
  invented('Everything is on https://oa.org/find-a-meeting/ and https://debtorsanonymous.org/meetings'), []);
check('a reply with no links costs nothing', invented('Call your sponsor today.'), []);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
