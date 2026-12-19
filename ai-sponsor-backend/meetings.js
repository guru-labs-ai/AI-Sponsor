/* ─── Real meetings the sponsor can hand out ─────────────────────────────────
   Until 20 Oct the sponsor had no meeting data at all. Asked for a meeting it
   could only name a website, and asked "which meetings are good" it had nothing
   to work with. meetings-refresh.js builds meetings-data.json from the
   fellowships' own directories (rules and their reasons live there); this file
   is the read side: which of those meetings are next for this person, in their
   own time.

   Two guards, both because a wrong link is worse than none:
   - the block is only added when their message is about meetings, and it
     tells the sponsor to copy links exactly and never offer anything else
   - a list older than STALE_AFTER_DAYS is never shown. The sponsor gets the
     official finder instead, which is exactly where it was before this existed.

   Never throws. Anything unexpected returns '' and the reply goes out without
   meeting data, which is the old behaviour, not a failure.
──────────────────────────────────────────────────────────────────────────── */
const path = require('path');
const fs = require('fs');

const DATA_FILE = path.join(__dirname, 'meetings-data.json');
const STALE_AFTER_DAYS = 21;
const PER_PROGRAM = 6;

/* Covered programs, and how somebody's signup answer names them. Registration
   stores the short code; the long names are there for people who typed it.
   "S Anon" and "Chronic Pain Anon" are real answers, so Al-Anon matches whole. */
const PROGRAMS = {
  DA: { match: /^(da|debtors anonymous)$/i, label: 'Debtors Anonymous', finder: 'https://debtorsanonymous.org/meeting-info/' },
  BDA: { match: /^(bda|business debtors anonymous)$/i, label: 'Business Debtors Anonymous', finder: 'https://debtorsanonymous.org/meeting-info/' },
  WA: { match: /^(wa|workaholics anonymous)$/i, label: 'Workaholics Anonymous', finder: 'https://workaholics-anonymous.org/meetings/' },
  UA: { match: /^(ua|underearners anonymous)$/i, label: 'Underearners Anonymous', finder: 'https://underearnersanonymous.org/meetings-underearners-anonymous/' },
  ACA: { match: /^(aca|adult children of alcoholics( (and|&) dysfunctional families)?)$/i, label: 'Adult Children of Alcoholics', finder: 'https://adultchildren.org/meeting-search/' },
  'Al-Anon': { match: /^(al-?anon|al anon)$/i, label: 'Al-Anon', finder: 'https://al-anon.org/al-anon-meetings/find-an-al-anon-meeting/' },
  AA: { match: /^(aa|alcoholics anonymous)$/i, label: 'Alcoholics Anonymous', finder: 'https://www.aa.org/find-aa' },
  NA: { match: /^(na|narcotics anonymous)$/i, label: 'Narcotics Anonymous', finder: 'https://www.na.org/meetingsearch/' },
  OA: { match: /^(oa|overeaters anonymous)$/i, label: 'Overeaters Anonymous', finder: 'https://oa.org/find-a-meeting/' },
  SLAA: { match: /^(slaa|sex and love addicts anonymous)$/i, label: 'Sex and Love Addicts Anonymous', finder: 'https://slaafws.org/onlinemeetings/' },
};

/* Programs people sign up with that we hold no meetings for yet. For these the
   sponsor leads with the official finder, never with "I can't" (Mariam, 21 Oct:
   "What kind of a start is that?"). Every link was checked live on 21 Oct; a
   program without a checked link is named, never given a made-up one. Food
   Addicts Anonymous is left out on purpose: foodaddicts.org is a different
   fellowship (Food Addicts in Recovery Anonymous). */
const OTHERS = {
  GA: { match: /^(ga|gamblers anonymous)$/i, mention: [/\bGA\b/, /\bgamblers anonymous\b|\bga(?=\s+(meetings?|groups?|zoom))/i], label: 'Gamblers Anonymous', finder: 'https://gamblersanonymous.org/find-a-meeting/' },
  MA: { match: /^marijuana anonymous$/i, mention: [/\bmarijuana anonymous\b/i], label: 'Marijuana Anonymous', finder: 'https://www.marijuana-anonymous.org/meetings' },
  'S-Anon': { match: /^s[- ]?anon\b/i, mention: [/\bs-?\s?anon\b/i], label: 'S-Anon', finder: 'https://sanon.org/find-a-meeting/' },
  EDA: { match: /^eating disorders anonymous$/i, mention: [/\beating disorders anonymous\b/i], label: 'Eating Disorders Anonymous', finder: 'https://eatingdisordersanonymous.org/meetings/' },
  CPA: { match: /^chronic pain anon(ymous)?$/i, mention: [/\bchronic pain anon(ymous)?\b/i], label: 'Chronic Pain Anonymous', finder: 'https://www.chronicpainanonymous.org/meetings' },
  /* Added 19 Dec 2026 after a Cocaine Anonymous member signed up under Other
     (Mariam: "add more info for cocaine anonymous in case we get someone
     again"). ca.org/meetings checked live that day. "CA" alone also means
     California, so a message only counts with meeting words after it. */
  CA: { match: /^(ca|c\.a\.|cocaine anonymous)$/i, mention: [/\bcocaine anonymous\b/i, /\bc\.?a\.?(?=\s+(meetings?|groups?|zoom))/i], label: 'Cocaine Anonymous', finder: 'https://ca.org/meetings/' },
  CoDA: { match: /^(coda|co-dependents anonymous|codependents anonymous)$/i, mention: [/\bCoDA\b/, /\bco-?dependents anonymous\b/i], label: 'Co-Dependents Anonymous', finder: null },
};

// Broad on purpose: a false positive costs a few hundred tokens, a miss costs
// somebody a meeting. The block itself tells the sponsor to ignore it when
// "meeting" turns out to mean meeting a friend.
const ASKS = /\b(meetings?|zoom|home ?group|online group)\b/i;

let cache = null;
let fixed = null;
function load() {
  if (!cache) {
    try {
      const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (!Array.isArray(data.meetings) || !data.generatedAt) return null;
      cache = data;
    } catch {
      return null;
    }
  }
  if (![...checks.values()].some((c) => c.verdict === 'fixed')) return cache;
  if (!fixed) fixed = { ...cache, meetings: cache.meetings.map(withFix) };
  return fixed;
}

/* What a person decided after checking a reported meeting (Matt, 30 Oct: "flags
   it for verification. Once confirmed, we correct or remove the listing").
   Listing link -> the latest check: { verdict: 'works' | 'gone' | 'fixed',
   newLink, passcode, at }. Set by server.js from the database. */
let checks = new Map();
function setChecks(rows) {
  const latest = new Map();
  for (const r of rows || []) {
    if (!r.link) continue;
    const had = latest.get(r.link);
    if (!had || Date.parse(r.at) > Date.parse(had.at)) latest.set(r.link, r);
  }
  checks = latest;
  fixed = null;
}

/* The listing link stays a meeting's name for reports and checks, whatever
   link it is offered with now. */
const listedLink = (m) => m.listed || m.link;

/* New details a person confirmed, laid over the directory's copy so every
   place that reads a meeting gets them. Once the directory updates its listing
   after the check, its copy is the newer one and wins. */
function withFix(m) {
  const c = checks.get(m.link);
  if (!c || c.verdict !== 'fixed') return m;
  if (Date.parse(m.sourceUpdated || '') > Date.parse(c.at)) return m;
  const link = c.newLink || m.link;
  const zoomId = (link.match(/\/j\/(\d{9,11})/) || [])[1];
  return { ...m, listed: m.link, link, meetingId: c.newLink ? zoomId || null : m.meetingId, passcode: c.passcode || m.passcode, fixedOn: c.at };
}

function asksAboutMeetings(text) {
  return ASKS.test(String(text || ''));
}

/* A program named in the message counts, whatever registration stored. People
   who started on WhatsApp have no program on file (5 of 42 on 21 Oct, Matt
   among them, whose test got no meetings at all), and anyone may ask about a
   second program. Short codes count in capitals anywhere, or in any case right
   before "meeting", so "da" or "wa" inside ordinary words never match. */
const BEFORE_MEETING = '(?=\\s+(meetings?|groups?|zoom))';
/* The full name as people type it, not only as the fellowship spells it. On
   1 Nov a member asked for a meeting by the full name with an apostrophe
   (debtor’s, curly), the name went unrecognised, and with five programs on file the sponsor asked which one
   (in the replay, 3 of 3) instead of searching DA. Apostrophe straight or
   curly, possessive or singular. */
const anon = (word) => `\\b${word}(?:s|['’]s|s['’])?\\s+anonymous\\b`;
const MENTIONS = {
  DA: [/\bDA\b/, new RegExp(`(?<!business )${anon('debtor')}|\\bda${BEFORE_MEETING}`, 'i')],
  BDA: [/\bBDA\b/, new RegExp(`\\bbusiness ${anon('debtor').slice(2)}|\\bbda${BEFORE_MEETING}`, 'i')],
  WA: [/\bWA\b/, new RegExp(`${anon('workaholic')}|\\bwa${BEFORE_MEETING}`, 'i')],
  UA: [/\bUA\b/, new RegExp(`${anon('underearner')}|\\bua${BEFORE_MEETING}`, 'i')],
  ACA: [/\bACA\b/, new RegExp(`\\badult child(?:ren)? of alcoholics?\\b|\\baca${BEFORE_MEETING}`, 'i')],
  'Al-Anon': [/\bal-?\s?anon\b/i],
  AA: [/\bAA\b/, new RegExp(`${anon('alcoholic')}|\\baa${BEFORE_MEETING}`, 'i')],
  NA: [/\bNA\b/, new RegExp(`${anon('narcotic')}|\\bna${BEFORE_MEETING}`, 'i')],
  OA: [/\bOA\b/, new RegExp(`${anon('overeater')}|\\boa${BEFORE_MEETING}`, 'i')],
  SLAA: [/\bslaa\b/i, new RegExp(`\\bsex (?:and|&) love ${anon('addict').slice(2)}`, 'i')],
};
/* Inside a conversation about meetings, people write "Ua?", "Bda?", "how about
   right now for da" and "al-anob" (21 Oct, Matt and Mariam). Short names then
   count in any case, and Al-Anon with a slipped last letter. Outside meeting
   talk the strict forms above still apply, so "da" in ordinary words is safe. */
const LOOSE = {
  DA: /\bda\b/i, BDA: /\bbda\b/i, WA: /\bwa\b/i, UA: /\bua\b/i, ACA: /\baca\b/i,
  'Al-Anon': /\bal[- ]?an[oa][a-z]\b/i, AA: /\baa\b/i, NA: /\bna\b/i, OA: /\boa\b/i, SLAA: /\bslaa\b/i,
};
/* Letters said apart, the way voice notes and phone keyboards write them:
   "o a" for OA (4 Nov). Unrecognised, the sponsor was
   handed no meetings and made up three OA meetings with Zoom links that did
   not exist. Same meeting-talk-only rule as LOOSE. */
const spacedLetters = (letters) => new RegExp(`\\b${letters.split('').join('(?:\\.\\s?|\\s)')}\\.?(?![a-z])`, 'i');
const SPACED = Object.fromEntries(['DA', 'BDA', 'WA', 'UA', 'ACA', 'AA', 'NA', 'OA', 'SLAA'].map((k) => [k, spacedLetters(k.toLowerCase())]));
function programsIn(text, { loose = false } = {}) {
  const t = String(text || '');
  return Object.keys(PROGRAMS).filter((key) => MENTIONS[key].some((re) => re.test(t))
    || (loose && ((LOOSE[key] && LOOSE[key].test(t)) || (SPACED[key] && SPACED[key].test(t)))));
}
function othersIn(text) {
  const t = String(text || '');
  return Object.keys(OTHERS).filter((key) => OTHERS[key].mention.some((re) => re.test(t)));
}
const ALL_LABELS = Object.values(PROGRAMS).map((p) => p.label).join(', ');

const fieldParts = (programField) => String(programField || '').split(',').map((s) => s.trim()).filter(Boolean);
// "DA, BDA, UA, ACA" -> ['DA', 'BDA', 'UA', 'ACA']
function programsOf(programField) {
  const parts = fieldParts(programField);
  return Object.keys(PROGRAMS).filter((key) => parts.some((p) => PROGRAMS[key].match.test(p)));
}
function othersOf(programField) {
  const parts = fieldParts(programField);
  return Object.keys(OTHERS).filter((key) => parts.some((p) => OTHERS[key].match.test(p)));
}

/* Said in every meetings block, because three things went wrong on 21 Oct:
   the sponsor kept saying "I can't look up meetings" after it could (its own
   earlier replies in the chat said so), it said "no UA list" when it simply
   had not been handed UA, and it made up underearnersanonymous.com. */
const ALL_FINDERS = [
  ...Object.values(PROGRAMS).map((p) => `${p.label} ${p.finder}`),
  ...Object.values(OTHERS).filter((o) => o.finder).map((o) => `${o.label} ${o.finder}`),
].join('; ');
/* 29 Oct: the sponsor offered "Want me to pull some DA meetings for you?", the
   person said yes, and with four programs on file the block said ask which one
   first. The not-two-questions-in-a-row rule then cut that question, so what
   went out was "Give me a sec, searching the DA finder", and nothing ever came:
   the sponsor cannot send a second message. Replayed on the live code, 0 of 5
   replies had meetings. server.js looks for this line to let the question
   through (asksWhichProgram), and it tells the sponsor why it must ask. */
const ASK_FIRST_LINE = 'This reply has no meetings in it, and you cannot send another message after it: the meetings come with your next reply, once they answer. So this reply must ask that question, even if your last message asked something too. Never say you are searching, pulling or finding meetings right now, and never "give me a sec".';
const asksWhichProgram = (block) => String(block || '').includes(ASK_FIRST_LINE);

/* Mariam, 5 Nov: asked "how many meetings across programs do you see?", it
   could only say it saw "big numbers in each one". The total, so it can say. */
function totalsLine(now = Date.now()) {
  const data = load();
  if (!data || !Array.isArray(data.meetings)) return null;
  const fresh = (p) => {
    const c = (data.checked && data.checked[p]) || data.generatedAt;
    return c && (now - Date.parse(c)) / 86400000 <= STALE_AFTER_DAYS;
  };
  const per = {};
  for (const m of data.meetings) if (fresh(m.program)) per[m.program] = (per[m.program] || 0) + m.days.length;
  const programs = Object.keys(per).sort((a, b) => per[b] - per[a]);
  if (!programs.length) return null;
  const n = (x) => x.toLocaleString('en-US');
  const total = programs.reduce((a, p) => a + per[p], 0);
  return `In all you hold ${n(total)} online meetings a week across ${programs.length} programs (${programs.map((p) => `${PROGRAMS[p] ? PROGRAMS[p].label : p} ${n(per[p])}`).join(', ')}), each from its program's official directory. If they ask how many meetings you have in all or across programs, give these numbers as written.`;
}

function standingLines() {
  const totals = totalsLine();
  return [
    ...(totals ? [totals] : []),
    `You can search real online meetings for: ${ALL_LABELS}. Never say you cannot look up meetings or schedules: you can. If earlier in this chat you said you could not, that has changed, so do not repeat it.`,
    /* The example names no program. It said "Just say UA and I'll search", and
       on 30 Oct the sponsor asked Matt "Which program, Matt? Say UA and I'll
       search." when nothing was on file: it copied the example word for word. */
    'If they ask about one of these programs and its meetings are not listed here, never say you have no list for it: say you will look and ask them to name it once more (for example "Name the program once more and I\'ll search.").',
    `Never make up a website. The official meeting finders are: ${ALL_FINDERS}.`,
  ];
}

/* What the sponsor says for a program it holds no meetings for: the finder
   first, as the answer itself. */
function otherLine(key) {
  const o = OTHERS[key];
  return o.finder
    ? `For ${o.label}: you do not hold their meetings, but the official finder lists every one: ${o.finder}. Lead with that link as the answer itself, warmly (for example "Here's where ${o.label} lists all its meetings, today's included: ${o.finder}"). Do not open with what you cannot do.`
    : `For ${o.label}: you do not hold their meetings. Point them warmly to ${o.label}'s official website by name, as the answer itself; never make up a link, and do not open with what you cannot do.`;
}

/* Building an Intl formatter is the slow part, and with thousands of meetings
   a request would build tens of thousands of them. One per zone and kind. */
const formatters = new Map();
function fmt(kind, zone, options) {
  const key = `${kind}|${zone}`;
  let f = formatters.get(key);
  if (!f) { f = new Intl.DateTimeFormat(kind.startsWith('gb') ? 'en-GB' : 'en-US', { timeZone: zone, ...options }); formatters.set(key, f); }
  return f;
}

/* "Pacific Time", "Central European Time": the zone as a person says it. */
function zoneName(zone) {
  try {
    return fmt('generic', zone, { timeZoneName: 'longGeneric' })
      .formatToParts(new Date()).find((p) => p.type === 'timeZoneName').value;
  } catch (e) {
    return zone;
  }
}

/* The page with every meeting for a program, in the time zone of whatever
   phone opens it (meetings.html). The sponsor gives two or three and this for
   the rest, in the same message: Mariam, 30 Oct. */
const ALL_MEETINGS_PAGE = 'https://getaisponsor.com/meetings';
const allMeetingsLink = (programs) => `${ALL_MEETINGS_PAGE}?p=${programs.map(encodeURIComponent).join(',')}`;

/* Their zone came only from their phone number, and that is wrong for anyone
   abroad or travelling: Matt has a 619 number, was in UTC-4, and on 30 Oct got
   every time in Los Angeles time. The sponsor names the zone with the times, and
   once in a while asks where they are. server.js looks for this line to note
   that it asked (asksWhereTheyAre), so it is not asked on every reply. */
const ZONE_CHECK_LINE = 'Their time zone is only a guess from their phone number.';
const asksWhereTheyAre = (block) => String(block || '').includes(`${ZONE_CHECK_LINE} Once`);

/* Minutes east of UTC for a zone at a given instant, from real DST rules.
   longOffset prints "GMT+01:00", or plain "GMT" at zero. */
function offsetMinutes(zone, instant) {
  const name = fmt('offset', zone, { timeZoneName: 'longOffset' })
    .formatToParts(new Date(instant)).find((p) => p.type === 'timeZoneName').value;
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  return m ? (m[1] === '-' ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10)) : 0;
}

/* "Tuesday 27 October": the day after today where they are. On 26 Oct, three
   days after a reply that said "through tomorrow, Sunday 25 October", the
   sponsor answered "tomorrow, Sunday 25 October" from that old reply. */
function tomorrowFor(zone, now) {
  const { y, mo, d } = dateIn(zone, now);
  return new Date(Date.UTC(y, mo, d + 1, 12)).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}

// "UTC-5", "UTC+5:30", "UTC+0", from minutes east of UTC.
function utcLabel(mins) {
  const a = Math.abs(mins);
  return `UTC${mins < 0 ? '-' : '+'}${Math.floor(a / 60)}${a % 60 ? `:${String(a % 60).padStart(2, '0')}` : ''}`;
}

/* Clock changes in these zones between two instants, from the zones' own
   rules, each to the minute. On 26 Oct the sponsor said US clocks go back on
   2 November (in 2026 it is the 1st), gave Los Angeles UTC-7 for a time after
   the change, then got the sum wrong. It is told these instead of recalling
   them. */
function clockChanges(zones, from, to) {
  const out = [];
  for (const zone of zones) {
    let t = from;
    let before = offsetMinutes(zone, t);
    while (t < to) {
      const next = Math.min(t + 6 * 3600000, to);
      const after = offsetMinutes(zone, next);
      if (after !== before) {
        let lo = t;
        let hi = next;
        while (hi - lo > 60000) {
          const mid = Math.floor((lo + hi) / 2);
          if (offsetMinutes(zone, mid) === before) lo = mid; else hi = mid;
        }
        out.push({ zone, at: hi - (hi % 60000), from: before, to: after });
        before = after;
      }
      t = next;
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

// "America/Chicago: clocks went back an hour at 2am on Sunday 1 November, from UTC-5 to UTC-6"
function clockChangeLine({ zone, at, from, to }, now) {
  const wall = new Date(at + from * 60000);
  const h = wall.getUTCHours();
  const mm = wall.getUTCMinutes();
  const time = `${h % 12 || 12}${mm ? `:${String(mm).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`;
  const day = fmt('gb-longdate', zone, { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(at - 60000));
  const hours = Math.abs(to - from) === 60 ? 'an hour' : `${Math.abs(to - from)} minutes`;
  return `${zone}: clocks ${at < now ? 'went' : 'go'} ${to < from ? 'back' : 'forward'} ${hours} at ${time} on ${day}, from ${utcLabel(from)} to ${utcLabel(to)}`;
}

// The instant at which it is y-mo-d hh:mm on the wall clock in `zone`.
function instantFor(zone, y, mo, d, hh, mm) {
  const guess = Date.UTC(y, mo, d, hh, mm);
  let t = guess - offsetMinutes(zone, guess) * 60000;
  // Second pass settles the hour either side of a clock change.
  t = guess - offsetMinutes(zone, t) * 60000;
  return t;
}

// The calendar date in `zone` at `instant`, as numbers.
function dateIn(zone, instant) {
  const parts = Object.fromEntries(fmt('date', zone, { year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(new Date(instant)).map((p) => [p.type, p.value]));
  return { y: Number(parts.year), mo: Number(parts.month) - 1, d: Number(parts.day) };
}

/* "in 1 hour 34 minutes", for a meeting starting within twelve hours, so the
   sponsor has a sense of how soon it is without doing clock sums. */
function startsIn(instant, now) {
  const mins = Math.round((instant - now) / 60000);
  if (mins <= 0 || mins >= 12 * 60) return '';
  const h = Math.floor(mins / 60);
  const mm = mins % 60;
  const parts = [];
  if (h) parts.push(`${h} hour${h === 1 ? '' : 's'}`);
  if (mm) parts.push(`${mm} minute${mm === 1 ? '' : 's'}`);
  return `in ${parts.join(' ')}`;
}

/* Every time this meeting starts in the coming week (or `ahead` days, when
   they ask about a later date), as instants. A meeting that began up to ten
   minutes ago still counts: most rooms let people in for a while. */
/* The date in a zone at `now`, remembered: a reply asks it for thousands of
   meetings that share a handful of zones (5 Nov, the speed test). */
const todayCache = new Map();
function todayIn(zone, now) {
  const key = `${zone}|${now}`;
  let d = todayCache.get(key);
  if (!d) {
    if (todayCache.size > 500) todayCache.clear();
    d = dateIn(zone, now);
    todayCache.set(key, d);
  }
  return d;
}

function starts(meeting, now, ahead = 7) {
  const [hh, mm] = meeting.start.split(':').map(Number);
  const today = todayIn(meeting.zone, now);
  const out = [];
  for (let k = -1; k <= ahead; k++) {
    const day = new Date(Date.UTC(today.y, today.mo, today.d + k));
    if (!meeting.days.includes(day.getUTCDay())) continue;
    const t = instantFor(meeting.zone, day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hh, mm);
    if (t >= now - 10 * 60000 && t < now + (ahead + 1) * 86400000) out.push(t);
  }
  return out.sort((a, b) => a - b);
}

/* How many there are beyond the few picks: still to start today, tomorrow,
   and over the next seven days, at any hour, in their own time. The same
   meetings the page shows for that program. Mariam, 5 Nov: show people there
   are plenty, today, tomorrow and the week, rather than only answering the
   one thing they asked. */
function plentyCounts(list, zone, now) {
  /* Cheap on purpose, it runs on every meeting reply (3,000 meetings in the
     speed test). A weekly meeting starts exactly once in any 7 days, so the
     week is a sum; only the next two days need real start times, and their
     midnights are worked out once. */
  const today = dateIn(zone, now);
  const tomorrowStarts = instantFor(zone, today.y, today.mo, today.d + 1, 0, 0);
  const dayAfterStarts = instantFor(zone, today.y, today.mo, today.d + 2, 0, 0);
  const out = { today: 0, tomorrow: 0, week: 0 };
  for (const m of list) {
    out.week += m.days.length;
    for (const at of starts(m, now, 2)) {
      if (at < now || at >= dayAfterStarts) continue;
      if (at < tomorrowStarts) out.today++;
      else out.tomorrow++;
    }
  }
  return out;
}

// "There are 6 DA meetings still to come today, 14 tomorrow and 95 over the next 7 days"
function plentyExample({ p, today, tomorrow, week }) {
  // The first number carries the noun, so "There is 1 BDA meeting", "There are 6 DA meetings".
  const noun = (n) => `${n} ${p} meeting${n === 1 ? '' : 's'}`;
  const parts = [];
  if (today) parts.push(`${noun(today)} still to come today`);
  if (tomorrow) parts.push(parts.length ? `${tomorrow} tomorrow` : `${noun(tomorrow)} tomorrow`);
  parts.push(parts.length ? `${week} over the next 7 days` : `${noun(week)} over the next 7 days`);
  const firstN = today || tomorrow || week;
  return `There ${firstN === 1 ? 'is' : 'are'} ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]}`;
}

// The next time this meeting starts, as an instant, or null.
function nextStart(meeting, now) {
  const all = starts(meeting, now);
  return all.length ? all[0] : null;
}

// "7:30pm", "9am"
function clock(instant, zone) {
  return fmt('time', zone, { hour: 'numeric', minute: '2-digit', hour12: true })
    .format(new Date(instant)).replace(':00', '').replace(' ', '').toLowerCase();
}

/* "today, Friday 23 October, at 9am", "Monday 26 October at 7am". The day and
   date are always written out. On 22 Oct, just after midnight in Pakistan, our
   "tomorrow" meant Saturday, but the sponsor counted it from its own date (still
   Thursday in UTC) and offered a Saturday meeting for Friday. `relative` is off
   when the zone is the meeting's and not theirs: their "today" is unknown. */
function describeWhen(instant, zone, now, { relative = true } = {}) {
  const time = clock(instant, zone);
  const date = fmt('gb-longdate', zone, { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(instant));
  if (instant < now) return `started ${Math.round((now - instant) / 60000)} minutes ago (${date}, ${time})`;
  const a = dateIn(zone, now);
  const b = dateIn(zone, instant);
  const gap = Math.round((Date.UTC(b.y, b.mo, b.d) - Date.UTC(a.y, a.mo, a.d)) / 86400000);
  const rel = !relative ? '' : gap === 0 ? 'today' : gap === 1 ? 'tomorrow' : '';
  return rel ? `${rel}, ${date}, at ${time}` : `${date} at ${time}`;
}

/* Some directories put the schedule in the name ("22:22 Presents: The Wheel of
   Surrender - Daily 9:00 PM PST"). On 22 Oct the sponsor took that 9pm as the
   time in Pakistan, where the meeting is at 9am. A schedule tag at the end of a
   name is dropped; a time anywhere else is part of the name and stays, and the
   block tells the sponsor a time in a name is never their time. */
const DAYWORD = '(?:daily|every ?day|(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?s?)';
const CLOCK = '\\d{1,2}(?:[:.]\\d{2})?\\s*(?:am|pm|a\\.m\\.|p\\.m\\.)';
const ZONEWORD = '(?:[ECMP][SD]?T|GMT|UTC|BST|CET|CEST|AEST|AEDT|UK|eastern|central|mountain|pacific)(?:\\s+time)?';
const SCHEDULE_TAIL = [
  new RegExp(`\\s*[-–|]\\s*(?:${DAYWORD}\\s+)?${CLOCK}(?:\\s*\\(?${ZONEWORD}\\)?)?\\s*$`, 'i'),
  new RegExp(`\\s*\\([^()]*${CLOCK}[^()]*\\)\\s*$`, 'i'),
  new RegExp(`\\s+${DAYWORD}\\s+${CLOCK}\\s*${ZONEWORD}\\s*$`, 'i'),
];
function cleanName(name) {
  let n = String(name || '').replace(/\s+/g, ' ').trim();
  for (const re of SCHEDULE_TAIL) {
    const shorter = n.replace(re, '').trim();
    if (shorter.length >= 4) n = shorter;
  }
  return n;
}

// Weekdays named in a message, as 0 (Sunday) to 6: "what about Saturday?"
const WEEKDAY_NAMES = [/\bsundays?\b/i, /\bmondays?\b/i, /\btues(day)?s?\b/i, /\bwed(nesday|s)s?\b/i, /\bthurs(day)?s?\b/i, /\bfridays?\b/i, /\bsaturdays?\b/i];
function weekdaysIn(text) {
  const t = String(text || '');
  return WEEKDAY_NAMES.map((re, i) => (re.test(t) ? i : -1)).filter((i) => i >= 0);
}

/* Most meetings are American, so "the next four" for somebody in London were
   all at midnight or later (seen 20 Oct). When we know where they are, only
   meetings starting in their waking hours are offered. */
const WAKING = { from: 7, to: 22 };
/* AA and Al-Anon have hundreds of meetings a day, so "the next two" were always
   the two starting this minute (21 Oct), and the earliest three of a day were
   7am, 9am and 11:30am, so asked for one after 7pm on 22 Oct the sponsor had
   none to give. Each of their days is cut into four parts and the first meeting
   in each part is offered, so morning, midday, afternoon and evening all have
   one. A program with few meetings fills the rest, two hours apart. */
const DAY_PARTS = [[7, 11], [11, 15], [15, 19], [19, 22]];
const PER_DAY = 4;
const MIN_GAP_MINUTES = 120;
// Today and the next day that has meetings, plus any weekday they name.
const DAYS_SHOWN = 2;

const LATE_NIGHT_WINDOW_MS = 2 * 3600000;
const inWaking = (hour) => hour >= WAKING.from && hour < WAKING.to;

function localHourAt(zone, instant) {
  return Number(fmt('gb-hour', zone, { hour: 'numeric', hour12: false })
    .format(new Date(instant))) % 24;
}
function localMinuteAt(zone, instant) {
  return Number(fmt('gb-minute', zone, { minute: 'numeric' }).format(new Date(instant)));
}

/* What they asked for, read from their message: a time ("after 7pm", "between
   6 and 9pm", "tomorrow evening"), a women's or men's meeting, or more days
   ("this week", "the following days"). On 23 Oct Bilal asked for AA after 7pm,
   a women's ACA meeting and "the following days". The block held four
   meetings a day for two days, so the sponsor told him "no match on my list"
   and "my list only runs through tomorrow" while the list held 32 AA meetings
   that evening, 4 women's ACA meetings and every day of the week. */
const TIME = '(\\d{1,2})(?:[:.](\\d{2}))?\\s*(am|pm|a\\.m\\.|p\\.m\\.)?';
// Minutes after midnight, or null. "after 7" alone is am or pm by guesswork,
// so it counts only when the message says evening, tonight or morning.
function toMinutes(h, m, mer, fallback) {
  let hh = Number(h);
  const mm = Number(m || 0);
  if (hh > 24 || mm > 59) return null;
  const me = String(mer || fallback || '').replace(/\./g, '').toLowerCase();
  if (!mer && !m && !fallback && hh < 13) return null;
  if (me === 'pm' && hh < 12) hh += 12;
  if (me === 'am' && hh === 12) hh = 0;
  return hh * 60 + mm;
}
const PARTS_OF_DAY = [
  [/\bmornings?\b/i, 6, 12],
  [/\blunch ?time\b|\blunch\b/i, 11, 14],
  [/\bafternoons?\b/i, 12, 17],
  [/\b(evenings?|tonight)\b/i, 17, 24],
  [/\bnights?\b/i, 19, 24],
];
function timeWindowIn(text) {
  const t = String(text || '').replace(/\b(noon|midday)\b/gi, '12pm');
  const fallback = /\b(tonight|evening|night)\b/i.test(t) ? 'pm' : /\bmorning\b/i.test(t) ? 'am' : '';
  let m = new RegExp(`\\bbetween\\s+${TIME}\\s*(?:and|to|-)\\s*${TIME}`, 'i').exec(t);
  if (m) {
    const from = toMinutes(m[1], m[2], m[3] || m[6], fallback);
    const to = toMinutes(m[4], m[5], m[6], fallback);
    if (from !== null && to !== null && to > from) return { from, to };
  }
  /* "after 10am" means later than 10, so a meeting at 10 is out; "from 10am"
     and "no earlier than 10am" keep it. "before 3pm" leaves 3pm out, "until
     3pm" and "no later than 3pm" keep it. Start times are whole minutes, so a
     minute either way draws the line. Both ends count: on 26 Oct "after 10 AM
     and before 3 PM" was read as 10am to midnight, and a 10am meeting offered. */
  const a = new RegExp(`\\b(after|(?<!no )later than|past|from|no earlier than)\\s+${TIME}`, 'i').exec(t);
  const b = new RegExp(`\\b(before|(?<!no )earlier than|until|till|by|no later than)\\s+${TIME}`, 'i').exec(t);
  let from = a ? toMinutes(a[2], a[3], a[4], fallback) : null;
  let to = b ? toMinutes(b[2], b[3], b[4], fallback) : null;
  if (from !== null && /^(after|later than|past)$/i.test(a[1])) from += 1;
  if (to !== null && /^(until|till|by|no later than)$/i.test(b[1])) to += 1;
  if (from !== null || to !== null) {
    const win = { from: from !== null ? from : 6 * 60, to: to !== null ? to : 24 * 60 };
    if (win.from < 24 * 60 && win.to > win.from) return win;
  }
  for (const [re, from, to] of PARTS_OF_DAY) if (re.test(t)) return { from: from * 60, to: to * 60 };
  // "at any time": the whole day, not only the sensible hours.
  if (/\b(any ?time|all day|whole day|any hour|no time)\b/i.test(t)) return { from: 0, to: 24 * 60 };
  return null;
}

/* A time zone they name for the times they ask about: "before 3 PM New York
   time", "use America/New_York". On 26 Oct Bilal asked for 10am to 3pm New
   York time and it was read as Pakistan time. A short code counts only right
   after a clock time ("10am EST"): meeting names carry them too. Where they
   are does not count as asking for another zone, so with both named ("in New
   York and Pakistan time") the other one wins. */
const ZONE_WORDS = [
  [/\b(new york|nyc?|eastern|us eastern|east coast)\s+time\b/i, /\d\s*(?:am|pm)?\s*(?:EST|EDT|ET)\b/, 'America/New_York'],
  [/\b(chicago|central|us central)\s+time\b/i, /\d\s*(?:am|pm)?\s*(?:CST|CDT|CT)\b/, 'America/Chicago'],
  [/\b(denver|mountain)\s+time\b/i, /\d\s*(?:am|pm)?\s*(?:MST|MDT)\b/, 'America/Denver'],
  [/\b(los angeles|la|pacific|west coast|california)\s+time\b/i, /\d\s*(?:am|pm)?\s*(?:PST|PDT|PT)\b/, 'America/Los_Angeles'],
  [/\b(london|uk|british)\s+time\b/i, /\d\s*(?:am|pm)?\s*(?:GMT|BST)\b/, 'Europe/London'],
  [/\b(pakistan|karachi|lahore|islamabad)\s+time\b/i, /\d\s*(?:am|pm)?\s*PKT\b/, 'Asia/Karachi'],
  [/\b(india|indian)\s+time\b/i, /\d\s*(?:am|pm)?\s*IST\b/, 'Asia/Kolkata'],
  [/\b(sydney|melbourne)\s+time\b/i, /\d\s*(?:am|pm)?\s*(?:AEST|AEDT)\b/, 'Australia/Sydney'],
  [/\b(dubai|uae)\s+time\b/i, null, 'Asia/Dubai'],
  [/\butc\s+time\b/i, /\d\s*(?:am|pm)?\s*UTC\b/, 'UTC'],
];
function zoneIn(text, userZone = null) {
  // A quoted meeting name ("6 am EST Check-up from the Neck Up") is not their ask.
  const t = String(text || '').replace(/["“][^"“”]*["”]/g, ' ');
  const named = [];
  const iana = /\b((?:America|Europe|Asia|Africa|Australia|Pacific|Atlantic|Indian)\/[A-Za-z_]+(?:\/[A-Za-z_]+)?)/.exec(t);
  if (iana) {
    try { new Intl.DateTimeFormat('en', { timeZone: iana[1] }); named.push({ at: iana.index, zone: iana[1] }); } catch { /* not a zone */ }
  }
  for (const [phrase, short, zone] of ZONE_WORDS) {
    for (const re of [phrase, short]) {
      const m = re && re.exec(t);
      if (m) named.push({ at: m.index, zone });
    }
  }
  const other = named.filter((x) => x.zone !== userZone).sort((x, y) => x.at - y.at);
  return other.length ? other[0].zone : null;
}

// 'women', 'men', 'all' (no women- or men-only ones) or null.
function genderAsked(text) {
  const t = String(text || '');
  const all = /\b(all genders?|any gender|every gender|mixed|open to (all|everyone|everybody))\b/i.test(t);
  const women = /\b(wom[ae]n'?s?|ladies|female)\b/i.test(t);
  const men = /\b(men'?s?|male)\b/i.test(t);
  if (all || (women && men)) return 'all';
  return women ? 'women' : men ? 'men' : null;
}

/* "Show all", "include all matches": on 26 Oct, asked for all 264 AA meetings
   on a Tuesday, the sponsor gave none and said it was "not holding back a
   bigger list". Asked for all, a day gets more picks, and the count says how
   many there are in all. */
const ALL_ASK = /\b(all|every|complete|entire|remaining)\b[^.?!]{0,40}\b(meetings?|matches|results|entries)\b|\bshow (me )?(all|everything)\b/i;
const PER_ALL = 8;
// "Any more", "another", "else": carrying on with the search they were on.
const CONTINUES = /\b(any ?more|more|another|others?|else|again|also|too|continu\w*|same|as well)\b/i;
const MORE_DAYS =/\b(this|next|the|whole|coming) week\b|\b(following|next|coming|other) (few |couple of )?days\b|\brest of the week\b|\blater (in|this) (the )?week\b|\bdays after\b|\bweek ahead\b/i;
const WEEKEND = /\bweekends?\b/i;

/* "A meeting right now". On 30 Nov a member asked for one "happening right
   now... I don't care if it's already started", and on 3 Dec for "a meeting of
   any fellowship right now". The list only held meetings starting from ten
   minutes before, so the sponsor had nothing on, sent them to the finder
   sites, and they said "I want u to find it". Asked like this, meetings that
   began in the last NOW_LOOKBACK_MS count too: joining late is normal.
   Only when they are asking for one: "right now I'm struggling, I went to a
   meeting" is not a request for a meeting that is on now. */
const NOW_ASK = /\b(?:now|on now|in progress|already (?:started|begun|going|running|on)|started already|join(?:ing)? (?:it |one )?late|mid[- ]?meeting|this (?:minute|moment)|as we speak)\b/i;
const MEETING_WORD = /\b(?:meetings?|zoom|groups?|fellowships?|rooms?)\b/i;
const NOW_REQUEST = /\?|\b(?:find|give|send|get|show|tell|need|want|looking for|is there|are there|any)\b/i;
const NOW_LOOKBACK_MS = 45 * 60000;
function asksForNow(text) {
  const t = String(text || '');
  return MEETING_WORD.test(t) && NOW_REQUEST.test(t) && NOW_ASK.test(t);
}

function askIn(text) {
  return {
    days: [...weekdaysIn(text), ...(WEEKEND.test(String(text || '')) ? [6, 0] : [])],
    window: timeWindowIn(text),
    want: genderAsked(text),
    week: MORE_DAYS.test(String(text || '')),
    all: ALL_ASK.test(String(text || '').replace(/\ball genders?\b/gi, '')),
    now: asksForNow(text),
  };
}

/* The days they name, as their calendar days: "tomorrow", "Saturday", "31
   October", "from 28 October through 1 November". On 26 Oct Bilal asked for
   Al-Anon from 28 October through 1 November; the block held today and
   tomorrow, so the sponsor said "no matching entry" for four days that each
   had dozens. Each comes back as { key, k, label }: k is days from today. */
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\b\\.?';
const DAYNUM = '(\\d{1,2})(?:st|nd|rd|th)?';
const DATE_RE = new RegExp(`\\b(?:${DAYNUM}\\s+(?:of\\s+)?${MONTH}|${MONTH}\\s+${DAYNUM}\\b)(?:,?\\s+(\\d{4}))?`, 'gi');
const RANGE_GAP = /^\s*,?\s*(?:-|–|to|through|thru|till|until)\s*(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?,?\s*)?$/i;
const WEEKDAY_WORD = '(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?';
const UNTIL_BEFORE = new RegExp(`\\b(?:through|thru|until|till|up to|up until)\\s+(?:${WEEKDAY_WORD},?\\s*)?$`, 'i');
const UNTIL_WEEKDAY = new RegExp(`\\b(?:through|thru|until|till|up to|up until)\\s+${WEEKDAY_WORD}\\b`, 'i');
const MAX_DAYS_AHEAD = 31;
const CLOCK_TALK = /\b(daylight|dst|clocks?|fall(s|ing)? back|fall-back|spring(s)? forward|utc offset|offsets?)\b/i;
const monthIndex = (s) => ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(s.slice(0, 3).toLowerCase());
const dayKey = ({ y, mo, d }) => `${y}-${mo}-${d}`;

/* ── Checks on the reply once it is written ─────────────────────────────────
   Bilal's retest, 3 Nov. Each of these was already a line in the meetings
   block, and the reply went against it anyway. A prompt line is a preference
   the model weighs, so these read what it actually wrote. */

// "9am", "12pm", "7:30pm", from minutes after midnight.
function clockWords(mins) {
  const h = Math.floor(mins / 60) % 24;
  const m = mins % 60;
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`;
}

/* A window from timeWindowIn, in words: "after 9am and before 12pm".
   timeWindowIn stores "after" and "until" a minute out, so that minute says
   which word they used. */
function windowWords({ from, to }) {
  if (from <= 0 && to >= 24 * 60) return 'at any hour';
  const start = from % 60 === 1 ? `after ${clockWords(from - 1)}` : `from ${clockWords(from)}`;
  const end = to >= 24 * 60 ? 'until midnight' : to % 60 === 1 ? `up to and including ${clockWords(to - 1)}` : `before ${clockWords(to)}`;
  return `${start} and ${end}`;
}

/* Did the reply ask which program? Only its questions count. Seen 3 Nov:
   "Which program, AA, ACA, DA, BDA, UA or Al-Anon?", "Al-Anon again, or a
   different program this time?", "Which program this time? Al-Anon, like
   we've been doing, or something else?", "Want me to stay with ACA, or ...?"
   A question naming a program counts too: it is only read on a reply that
   gave no meetings, where any such question is asking instead of answering. */
const PROGRAM_NAMED = new RegExp(`\\b(${[...Object.keys(PROGRAMS), ...Object.keys(OTHERS)].map((k) => k.replace('-', '-?')).join('|')})\\b`);
function asksForProgram(text) {
  return String(text || '').split(/(?<=[.!?])\s+|\n+/)
    .filter((s) => s.trim().endsWith('?'))
    .some((s) => /\b(programs?|programmes?|fellowships?)\b|\bagain,?\s+or\b|\bor\s+(something|anything|another|a different)\b/i.test(s)
      || PROGRAM_NAMED.test(s) || /\bal-?anon\b|\bnar-?anon\b/i.test(s));
}

/* Asking for more meetings ("Anymore meetings tomorrow?", "any more
   meetings"), not telling the sponsor about one ("I went to another meeting
   today"). Only then is a "which program?" reply written again: asked how
   the AA meeting went, a question about AA is the right reply. */
const REQUEST = /\b(any|show|find|give|send|list|need|want|looking|search|pull|got|please)\b/i;
function asksForMoreMeetings(message) {
  const t = String(message || '').trim();
  return asksAboutMeetings(t) && CONTINUES.test(t) && (/\?$/.test(t) || REQUEST.test(t));
}

/* A clock-change date that is not the real one. On 3 Nov the block said
   "clocks went back an hour at 2am on Sunday 1 November" for New York,
   Denver and Los Angeles, and the reply said US clocks fell back "on 2
   November". It did the same on 26 Oct, and in 2 of 4 replays. Nobody had
   asked about clocks; it volunteered the note.

   Only a date that follows a change word ("fell back on", "shift on",
   "changed on") in a sentence about clocks is read, so "so by 7 November the
   US is on standard time" is left alone. It is checked against the real
   changes in the places the sentence names (all of them if it names none),
   from the same time zone rules as the block. A date within a week of a real
   change becomes that change's date; anything else is left as written,
   because we cannot tell what it meant. */
const CLOCK_WORDS = /\b(daylight|dst|clocks?|standard time|summer time|winter time|time change)\b|\b(fall|falls|fell|spring|springs|sprang)\s+(back|forward)\b/i;
const LEAD_CLOCK = /\b(back|forward|clocks?|dst|daylight|standard time|summer time|winter time|time change)\b/i;
const CHANGE_VERB = /\b(fall|falls|fell|falling|go|goes|went|going|turn|turns|turned|spring|springs|sprang|move|moves|moved|shift|shifts|shifted|change|changes|changed|changing|end|ends|ended|start|starts|started|begin|begins|began|switch|switches|switched)\b/i;
const CLOCK_DATE = new RegExp(`\\b(?:(${WEEKDAY_WORD}),?\\s+)?(?:${DAYNUM}\\s+(?:of\\s+)?${MONTH}|${MONTH}\\s+${DAYNUM}\\b)`, 'gi');
const CLOCK_REGIONS = [
  { caps: /\b(US|U\.S|USA|NYC?|LA)\b/, words: /\b(america|american|united states|canada|canadian|new york|los angeles|chicago|denver|eastern|central|mountain|pacific)\b/i, zones: ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles'] },
  { caps: /\b(UK|EU)\b/, words: /\b(britain|british|england|london|ireland|irish|dublin|europe|european|germany|berlin|france|paris|spain|madrid|italy|rome|netherlands|amsterdam)\b/i, zones: ['Europe/London', 'Europe/Dublin', 'Europe/Berlin'] },
  { caps: /\bAU\b/, words: /\b(australia|australian|sydney|melbourne|adelaide|canberra)\b/i, zones: ['Australia/Sydney', 'Australia/Adelaide'] },
  { caps: /\bNZ\b/, words: /\b(new zealand|auckland|wellington)\b/i, zones: ['Pacific/Auckland'] },
  { caps: null, words: /\b(israel|israeli|jerusalem|tel aviv)\b/i, zones: ['Asia/Jerusalem'] },
];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAY_WORDS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Every real change in those places within 200 days either side, worked out once a day.
let realChanges = { day: null, list: [] };
function realChangesAround(now) {
  const day = Math.floor(now / 86400000);
  if (realChanges.day !== day) {
    const zones = [...new Set(CLOCK_REGIONS.flatMap((r) => r.zones))];
    realChanges = {
      day,
      list: clockChanges(zones, now - 200 * 86400000, now + 200 * 86400000).map((c) => {
        const { y, mo, d } = dateIn(c.zone, c.at - 60000); // the date on their wall clock as it changed
        return { zone: c.zone, mo, d, weekday: new Date(Date.UTC(y, mo, d)).getUTCDay(), day: Date.UTC(y, mo, d) / 86400000 };
      }),
    };
  }
  return realChanges.list;
}

function fixClockDates(text, now = Date.now()) {
  const src = String(text || '');
  const fixed = [];
  if (!CLOCK_WORDS.test(src)) return { text: src, fixed };
  const out = src.replace(/[^.!?\n]+[.!?]*/g, (sentence) => {
    if (!CLOCK_WORDS.test(sentence)) return sentence;
    const named = CLOCK_REGIONS.filter((r) => (r.caps && r.caps.test(sentence)) || r.words.test(sentence));
    const zones = new Set((named.length ? named : CLOCK_REGIONS).flatMap((r) => r.zones));
    let real = null;
    let prevEnd = 0;
    return sentence.replace(CLOCK_DATE, (whole, wd, d1, m1, m2, d2, offset) => {
      const lead = sentence.slice(Math.max(prevEnd, offset - 40), offset);
      prevEnd = offset + whole.length;
      // "fell back on", "clocks changed on", "DST ends": a change word, and the clocks, just before it.
      if (!CHANGE_VERB.test(lead) || !LEAD_CLOCK.test(lead)) return whole;
      const d = Number(d1 || d2);
      const mo = monthIndex(m1 || m2);
      if (d < 1 || d > 31 || mo < 0) return whole;
      // The year that puts the date they wrote nearest to now.
      const today = Math.floor(now / 86400000);
      const thisYear = new Date(now).getUTCFullYear();
      const said = [thisYear - 1, thisYear, thisYear + 1].map((y) => Date.UTC(y, mo, d) / 86400000)
        .sort((a, b) => Math.abs(a - today) - Math.abs(b - today))[0];
      real = real || realChangesAround(now).filter((c) => zones.has(c.zone));
      if (real.some((c) => c.day === said)) return whole;
      const near = real.filter((c) => Math.abs(c.day - said) <= 7).sort((a, b) => Math.abs(a.day - said) - Math.abs(b.day - said));
      if (!near.length) return whole;
      const c = near[0];
      // Two places changing on different days, equally near: we cannot tell which it meant.
      if (near.some((x) => x.day !== c.day && Math.abs(x.day - said) === Math.abs(c.day - said))) return whole;
      // A day-first month can carry the sentence's full stop ("on 7 March."): it stays at the end.
      const stop = d1 && /\.$/.test(whole) ? '.' : '';
      const month = c.mo === mo ? (m1 || m2).replace(/\.$/, '') : MONTH_NAMES[c.mo];
      const date = d1 ? `${c.d} ${month}` : `${month} ${c.d}`;
      const corrected = wd ? `${DAY_WORDS[c.weekday]}${(/^[a-z]+(,?\s+)/i.exec(whole) || ['', ' '])[1]}${date}` : date;
      fixed.push({ said: whole.replace(/\.$/, ''), now: corrected });
      return corrected + stop;
    });
  });
  return { text: out, fixed };
}

function datesIn(text, zone, now) {
  /* A date they mention is not always a day they want meetings for: "US
     clocks fall back on November 1, not November 2", "November 2 is Monday"
     (Bilal, 26 Oct). A sentence about clocks that does not ask for meetings is
     left out, and so is a date after "not" or followed by "is Monday". */
  const t = String(text || '').split(/(?<=[.!?])\s+/)
    .map((s) => (CLOCK_TALK.test(s) && !/\bmeetings?\b/i.test(s) ? ' '.repeat(s.length) : s)).join(' ');
  const today = dateIn(zone, now);
  const base = Date.UTC(today.y, today.mo, today.d);
  const found = [];
  const left = []; // the spans left out, so "is Monday" is not then read as a day either
  for (const m of t.matchAll(DATE_RE)) {
    const d = Number(m[1] || m[4]);
    const mo = monthIndex(m[2] || m[3]);
    if (d < 1 || d > 31) continue;
    if (/\bnot\s+(?:on\s+)?$/i.test(t.slice(Math.max(0, m.index - 8), m.index))) continue;
    const statement = new RegExp(`^\\s*(?:is|was|falls on)\\s+(?:a\\s+)?${WEEKDAY_WORD}\\b`, 'i').exec(t.slice(m.index + m[0].length));
    if (statement) { left.push([m.index, m.index + m[0].length + statement[0].length]); continue; }
    let y = m[5] ? Number(m[5]) : today.y;
    if (!m[5] && Date.UTC(y, mo, d) < base - 7 * 86400000) y += 1; // "2 January", said in December
    found.push({ at: m.index, end: m.index + m[0].length, k: Math.round((Date.UTC(y, mo, d) - base) / 86400000) });
  }
  const ks = [];
  /* "the remaining dates through Sunday, 1 November" has no first date: it
     runs from today. On 26 Oct it was read as Sunday alone, the week's other
     meetings were not in front of the sponsor, and it took back a list it had
     given a minute before. */
  const rangeEnds = new Set();
  found.forEach((f, i) => {
    const next = found[i + 1];
    if (next && next.k > f.k && RANGE_GAP.test(t.slice(f.end, next.at))) {
      for (let k = f.k; k < next.k; k++) ks.push(k);
      rangeEnds.add(i + 1);
    } else if (!rangeEnds.has(i) && UNTIL_BEFORE.test(t.slice(Math.max(0, f.at - 40), f.at))) {
      for (let k = 0; k <= f.k; k++) ks.push(k);
    } else ks.push(f.k);
  });
  const untilDay = !found.length && UNTIL_WEEKDAY.exec(t);
  if (untilDay) {
    const w = weekdaysIn(untilDay[0])[0];
    for (let k = 0; k <= (w - new Date(base).getUTCDay() + 7) % 7; k++) ks.push(k);
  }
  if (!found.length && !untilDay) {
    const rest = left.reduce((s, [a, b]) => s.slice(0, a) + ' '.repeat(b - a) + s.slice(b), t);
    if (/\bday after tomorrow\b/i.test(rest)) ks.push(2);
    else if (/\btomorrow\b/i.test(rest)) ks.push(1);
    if (/\b(today|tonight)\b/i.test(rest)) ks.push(0);
    for (const w of weekdaysIn(rest)) ks.push((w - new Date(base).getUTCDay() + 7) % 7);
  }
  return [...new Set(ks)].filter((k) => k >= 0 && k <= MAX_DAYS_AHEAD).sort((a, b) => a - b).map((k) => {
    const x = new Date(base + k * 86400000);
    return {
      key: dayKey({ y: x.getUTCFullYear(), mo: x.getUTCMonth(), d: x.getUTCDate() }),
      k,
      label: x.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }),
    };
  });
}

/* Meetings they name. On 26 Oct Bilal asked whether "Legacy Study AFG",
   "First Things First AFG" and "Just for Today AFG" meet on Saturday 31
   October. All three do; not shown the third, the sponsor called it unknown.
   A whole name in the message counts, or a quoted part of one. */
function namedIn(text, data, programs) {
  const t = String(text || '').toLowerCase();
  if (!t || !data) return [];
  const quoted = [...String(text).matchAll(/["“”]([^"“”]{6,80}?)["“”]/g)]
    .map((m) => m[1].toLowerCase().replace(/[\s.,;:!?]+$/, '').trim())
    .filter((q) => q.length >= 6);
  return data.meetings.filter((m) => programs.includes(m.program)).filter((m) => {
    const n = cleanName(m.name).toLowerCase();
    return (n.length >= 10 && t.includes(n)) || quoted.some((q) => n.includes(q));
  }).slice(0, 8);
}

/* A women- or men-only meeting is offered only when it fits what they asked;
   asked for neither, open ones come first and gendered ones may follow. */
const fits = (want) => (x) => (want === 'all' ? !x.m.who : want ? !x.m.who || x.m.who === want : true);
const rank = (want) => (x) => (want && want !== 'all' ? (x.m.who === want ? 0 : 1) : (x.m.who ? 1 : 0));

// With the whole week shown, three a day (morning, afternoon, evening) keeps it readable.
/* Two a day for a week (Mariam, 5 Nov): fourteen meetings fit one WhatsApp
   message (Meta caps one at 4,096 characters); the page holds the rest. */
const WEEK_PARTS = [[7, 15], [15, 22]];

/* One day's picks. Within a part of the day an open meeting comes before a
   women- or men-only one, which the sponsor may only offer when it fits them. */
function spreadDay(list, want = null, week = false, used = null) {
  const ok = list.filter(fits(want));
  const better = rank(want);
  /* Over a week, a meeting already picked for another day gives way to one
     that was not (5 Nov replay: one daily 3pm phone meeting filled Monday to
     Thursday). It is only used again when a part of the day has nothing else. */
  const unused = (x) => !used || !used.has(x.m.id);
  const picked = [];
  for (const [from, to] of week ? WEEK_PARTS : DAY_PARTS) {
    const inPart = ok.filter((x) => x.h >= from && x.h < to);
    const first = inPart.find((x) => better(x) === 0 && unused(x)) || inPart.find(unused)
      || inPart.find((x) => better(x) === 0) || inPart[0];
    if (first) picked.push(first);
  }
  if (used) for (const x of picked) used.add(x.m.id);
  for (const x of ok) {
    if (picked.length >= (week ? WEEK_PARTS.length : PER_DAY)) break;
    if (picked.every((p) => Math.abs(p.at - x.at) >= MIN_GAP_MINUTES * 60000)) picked.push(x);
  }
  return picked.sort((a, b) => a.at - b.at);
}

/* Asked for a time, the day's picks all fall inside it: the best fits first,
   half an hour apart so they are real choices, then the rest. */
const PER_WINDOW = 5;
function windowDay(list, want = null, week = false, win = null, most = null) {
  const ok = list.filter(fits(want));
  const better = rank(want);
  const max = most || (week ? WEEK_PARTS.length : PER_WINDOW);
  const picked = [];
  /* A wide window ("at any time", "evening") is cut into parts so the picks
     spread across it, not the first few after it opens. */
  if (win && win.to - win.from > 6 * 60) {
    const size = (win.to - win.from) / max;
    for (let i = 0; i < max; i++) {
      const inPart = ok.filter((x) => x.mins >= win.from + i * size && x.mins < win.from + (i + 1) * size);
      const first = inPart.find((x) => better(x) === 0) || inPart[0];
      if (first) picked.push(first);
    }
  }
  for (const pass of [0, 1]) {
    for (const x of ok) {
      if (picked.length >= max) break;
      if (better(x) !== pass) continue;
      if (picked.every((p) => Math.abs(p.at - x.at) >= 30 * 60000)) picked.push(x);
    }
  }
  return picked.sort((a, b) => a.at - b.at);
}

// The same meeting at the same time once: one on now can also be a day's pick.
function withoutRepeats(list) {
  const seen = new Set();
  return list.filter(({ m, at }) => {
    const k = `${m.id}@${at}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/* Each program's picks, and, when they named days, how many of everything
   held fit what they asked on each of those days (counts), so a "none" the
   sponsor says is checked against every meeting, not the few it was shown. */
function upcoming(programs, now, data, userZone, ask = {}) {
  const askedDays = ask.days || [];
  const dates = ask.dates || [];
  const wanted = dates.length ? new Set(dates.map((x) => x.key)) : null;
  const ahead = dates.length ? Math.max(7, dates[dates.length - 1].k + 1) : 7;
  const perDayFew = ask.week || dates.length > 2;
  const win = ask.window || null;
  // The zone their days and times are in: theirs, or one they named.
  const frame = ask.zone || userZone;
  const out = {};
  const counts = {};
  for (const p of programs) {
    const mine = data.meetings.filter((m) => m.program === p);
    /* Asked for one now: what is on this minute (begun in the last 45 minutes)
       and what starts in the next two hours, soonest first, open before
       women- or men-only. Not when they named other days than today. */
    const today = dayKey(dateIn(frame || 'UTC', now));
    const rightNow = ask.now && (!wanted || wanted.has(today))
      ? mine.flatMap((m) => starts(m, now - NOW_LOOKBACK_MS, 1).map((at) => ({ m, at })))
        .filter((x) => x.at >= now - NOW_LOOKBACK_MS && x.at <= now + LATE_NIGHT_WINDOW_MS)
        .filter(fits(ask.want))
        .sort((a, b) => (a.m.who ? 1 : 0) - (b.m.who ? 1 : 0) || a.at - b.at)
      : [];
    if (!userZone) {
      const next = mine
        .map((m) => ({ m, at: nextStart(m, now) }))
        .filter((x) => x.at !== null)
        .sort((a, b) => a.at - b.at);
      out[p] = withoutRepeats([...rightNow.slice(0, 2), ...next]).slice(0, PER_PROGRAM);
      continue;
    }
    const days = new Map(); // their calendar day -> its meetings in waking hours, in time order
    const all = mine.flatMap((m) => starts(m, now, ahead).map((at) => ({ m, at }))).sort((a, b) => a.at - b.at);
    for (const x of all) {
      const h = localHourAt(userZone, x.at);
      const mins = localHourAt(frame, x.at) * 60 + localMinuteAt(frame, x.at);
      // A time they asked for wins over "a sensible hour": they chose it.
      if (win) {
        if (mins < win.from || mins >= win.to) continue;
      } else if (!inWaking(h)) continue;
      const { y, mo, d } = dateIn(frame, x.at);
      const key = dayKey({ y, mo, d });
      if (wanted && !wanted.has(key)) continue;
      if (!days.has(key)) days.set(key, { weekday: new Date(Date.UTC(y, mo, d)).getUTCDay(), list: [] });
      days.get(key).list.push({ ...x, h, mins });
    }
    /* Up late (10pm to 7am for them), somebody asking for a meeting may need
       one now, not at a sensible hour tomorrow. Then the next two starting
       within two hours are offered too, whatever the hour. Not when they
       named a time, or days other than today: then that is what they want. */
    const nowHour = localHourAt(userZone, now);
    const late = !win && (!wanted || wanted.has(dayKey(dateIn(frame, now)))) && (nowHour < WAKING.from || nowHour >= WAKING.to);
    const night = late
      ? all.filter((x) => x.at <= now + LATE_NIGHT_WINDOW_MS && !inWaking(localHourAt(userZone, x.at))).filter(fits(ask.want))
      : [];
    // Open before women- or men-only, and not two starting at the same time.
    const soonest = [];
    for (const x of [...rightNow, ...night.filter((n) => !n.m.who), ...night.filter((n) => n.m.who)]) {
      if (soonest.length >= 2) break;
      if (soonest.every((s) => Math.abs(s.at - x.at) >= 30 * 60000)) soonest.push(x);
    }
    soonest.sort((a, b) => a.at - b.at);
    const usedThisWeek = perDayFew ? new Set() : null;
    const picks = new Map([...days.entries()]
      .filter(([, day], i) => wanted || ask.week || i < DAYS_SHOWN || askedDays.includes(day.weekday))
      .map(([key, day]) => [key, ask.all && !perDayFew
        ? windowDay(day.list, ask.want, false, win || { from: WAKING.from * 60, to: WAKING.to * 60 }, PER_ALL)
        : win ? windowDay(day.list, ask.want, perDayFew, win) : spreadDay(day.list, ask.want, perDayFew, usedThisWeek)]));
    out[p] = withoutRepeats([...soonest, ...[...picks.values()].flat()]);
    // Per day: how many fit, and how many of those are shown, so it never takes the few for all.
    if (wanted) {
      counts[p] = dates.map(({ key, label }) => ({
        label,
        n: ((days.get(key) || {}).list || []).filter(fits(ask.want)).length,
        shown: (picks.get(key) || []).length,
      }));
    }
  }
  return { lists: out, counts };
}

/* Meetings the sponsor already gave them, found by Zoom link or meeting ID in
   the chat. Asked about one later ("I couldn't find that passcode"), it needs
   the meeting in front of it. On 22 Oct it did not have it: the meeting had
   started twenty minutes before, so it was off the list, and the follow-up
   named no program, so the sponsor was asking "which program?". It said it
   could not verify details that were right. */
function alreadyGiven(text, data) {
  const t = String(text || '');
  if (!t || !data) return [];
  const digits = t.replace(/[\s-]/g, '');
  /* In the order they came up, every listing of each room, up to fourteen. It
     was the first six in file order: on 26 Oct one room with three listings
     took half of them, three meetings it had just given were not here, and the
     sponsor said it had given them "without them being in front of me". */
  const at = (m) => { const i = m.link ? t.indexOf(m.link) : -1; return i >= 0 ? i : t.length; };
  // A corrected meeting given before the correction was given with its old link.
  return data.meetings.filter((m) => (m.link && t.includes(m.link)) || (m.listed && t.includes(m.listed)) || (m.meetingId && digits.includes(m.meetingId)))
    .sort((a, b) => at(a) - at(b)).slice(0, 14);
}

/* Telling us a meeting did not work. Our list is a copy of each directory,
   so a group that stops meeting or changes its link without updating its
   listing leaves us offering a dead room. When somebody says one did not
   work, the sponsor ends its reply with
     [[meeting-problem: <link> | <what happened> | <the right details>]]
   which is taken out here before anyone sees it (Mariam, 27 Oct). The third
   part is only there when they told it the right link, passcode or time
   (Matt, 30 Oct), and nobody is offered those until a person has checked them. */
const PROBLEM_MARKER = /\[\[\s*meeting-problem\s*:\s*([^|\]]*?)\s*(?:\|\s*([^|\]]*?)\s*)?(?:\|\s*([^\]]*?))?\s*\]\]/gi;
function meetingProblemsIn(reply, data = load()) {
  const problems = [];
  const clean = String(reply || '').replace(PROBLEM_MARKER, (all, link, what, fix) => {
    const given = String(link || '').trim();
    const digits = given.replace(/\D/g, '');
    const m = ((data && data.meetings) || []).find((x) => x.link === given || x.listed === given || (x.meetingId && digits.includes(x.meetingId)));
    if (m) problems.push({ link: listedLink(m), name: cleanName(m.name), program: m.program, source: m.source || null, what: String(what || '').trim().slice(0, 200), fix: String(fix || '').trim().slice(0, 300) || null });
    return '';
  }).replace(/[ \t]+\n/g, '\n').trim();
  return { clean, problems };
}

/* Which links not to offer, by listing link -> { day, what }:
   - reported in the last 60 days and nobody has checked it since, while it
     waits for a person to look
   - checked and found to have stopped, for good
   Either way only until its listing is updated in its directory (the group may
   have fixed it). Checked and working, or checked with new details, it is
   offered again. */
const REPORT_DAYS = 60;
function hiddenFrom(reports, now = Date.now(), data = load(), checked = checks) {
  const updated = new Map();
  for (const m of (data && data.meetings) || []) {
    const t = Date.parse(m.sourceUpdated || '');
    if (!Number.isNaN(t)) updated.set(listedLink(m), Math.max(updated.get(listedLink(m)) || 0, t));
  }
  const day = (at) => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
  const out = new Map();
  for (const r of reports || []) {
    const at = Date.parse(r.at);
    if (!r.link || Number.isNaN(at) || now - at > REPORT_DAYS * 86400000) continue;
    if ((updated.get(r.link) || 0) > at) continue;
    const c = checked.get(r.link);
    if (c && Date.parse(c.at) >= at) continue;
    out.set(r.link, { day: day(at), what: r.what || '' });
  }
  for (const [link, c] of checked) {
    const at = Date.parse(c.at);
    if (c.verdict !== 'gone' || out.has(link) || (updated.get(link) || 0) > at) continue;
    out.set(link, { day: day(at), what: 'checked, it has stopped' });
  }
  return out;
}

/* One meeting as the sponsor sees it. Time first, then the name, so a time
   inside a name is never read as theirs. "Listed as" and the source are there
   so that, questioned, the sponsor can show where a meeting comes from. */
function meetingLine(m, at, userZone, now, askZone = null) {
  const when = userZone ? describeWhen(at, userZone, now) : `${describeWhen(at, m.zone, now, { relative: false })} ${m.zone} time`;
  const soon = startsIn(at, now);
  const fields = [soon ? `${when} (${soon})` : when];
  // Asked in another zone, the time there too, worked out here, never by the sponsor.
  if (userZone && askZone) fields.push(`${describeWhen(at, askZone, now, { relative: false })} ${askZone} time`);
  fields.push(`"${cleanName(m.name)}"`);
  // Its own date and UTC offset there too, so asked "what offset, which day there?" it never works one out.
  if (userZone) fields.push(`listed as ${fmt('gb-longdate', m.zone, { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(at))}, ${clock(at, m.zone)} ${m.zone} time (${utcLabel(offsetMinutes(m.zone, at))})`);
  /* Said either way. On 23 Oct a UA listing that gives neither was called
     "LGBTQ only" from its name, then "open to everyone" from nothing. */
  fields.push(m.access || 'open or closed not stated on its listing');
  if (m.who) fields.push(`${m.who} only`);
  /* Phone meetings have no link to show: their link is a tel: URI kept only so
     every link-keyed check here (already given, reported) works the same. */
  if (m.phone) {
    fields.push(`by phone: call ${m.phone.number}${m.phone.code ? `, access code ${m.phone.code}` : ''}`);
  } else {
    fields.push(m.platform ? `on ${m.platform}: ${m.link}` : m.link);
    if (m.passcode) fields.push(`passcode ${m.passcode}`);
    /* Kept since 30 Oct. Some rooms need no passcode; others will ask, and the
       listing is where the group says who to contact. */
    else if (m.passcodeListed === false) fields.push('no passcode listed: if it asks for one, its source listing shows who to contact');
  }
  if (m.source) fields.push(`source ${m.source}`);
  if (m.listingNumber) fields.push(`meeting # ${m.listingNumber} on its listing`);
  return `- ${fields.join(' | ')}`;
}

/* The system block, or '' when there is nothing to add. userZone is where they
   are (from their phone number); without it, times are given in each meeting's
   own zone and labelled as such, never silently converted to a guess. */
function buildMeetingsBlock({ message, programField, userZone, zoneTold = false, zoneCheckDue = false, now = Date.now(), recentMessages = '', lastUserMessage = '', earlierChat = '', earlierAsks = [], reported = new Map() }) {
  try {
    const meetingTalk = asksAboutMeetings(message) || asksAboutMeetings(recentMessages);
    const named = programsIn(message, { loose: meetingTalk });
    /* A conversation about meetings carries on past the message that started
       it: "AA" answering "Which program?", "any more tomorrow?", "and Friday?".
       recentMessages is their previous message and the sponsor's reply (the
       sponsor's question alone is often just "Which program?", seen 21 Oct),
       so while either of those was about meetings, this turn gets the block. */
    if (!meetingTalk) return '';
    /* Which program, Mariam's rules (21 Oct):
       - named now (one or several): those, whatever they registered with,
         since people move between programs (Matt asked the same)
       - else named just before ("any more tomorrow?" after asking for AA)
       - else the program of a meeting it just gave them, which they are now
         asking about (Bilal's QA, 22 Oct)
       - else exactly one program on file: that one, straight away
       - else several on file: ask "Which program, or programs, are you
         looking for?" first
       - else nothing on file (started on WhatsApp): ask what programs they
         are looking for today, and that you will search
       Never open with "I can't". */
    const data = load();
    /* Each program carries its own check date, because one directory can fail
       while the others refresh. Files from before that have only generatedAt. */
    const checkedAt = (p) => Date.parse((data && data.checked && data.checked[p]) || (data && data.generatedAt));
    const isFresh = (p) => (now - checkedAt(p)) / 86400000 <= STALE_AFTER_DAYS;
    const asked = alreadyGiven(`${message}\n${recentMessages}`, data).filter((m) => isFresh(m.program));
    const namedOthers = othersIn(message);
    const nowNamed = named.length || namedOthers.length;
    let programs = nowNamed ? named : programsIn(lastUserMessage, { loose: true });
    let others = nowNamed ? namedOthers : othersIn(lastUserMessage);
    if (!programs.length && !others.length && asked.length) programs = [...new Set(asked.map((m) => m.program))];
    /* Still nothing: the program they asked about a few messages back. On 23
       Oct Bilal asked for "aa tonight", asked for his dashboard link, then
       "any more tomorrow?"; with eleven programs on file the sponsor drifted to
       DA. earlierAsks is their own messages from the last six, oldest first;
       short names count in any case only in a short answer or meeting talk. */
    if (!programs.length && !others.length) {
      for (const t of [...earlierAsks].reverse()) {
        const loose = asksAboutMeetings(t) || String(t).trim().split(/\s+/).length <= 8;
        const found = programsIn(t, { loose });
        const foundOthers = othersIn(t);
        if (found.length || foundOthers.length) { programs = found; others = foundOthers; break; }
      }
    }
    /* Not named now but carried from their earlier asks. Shown ACA meetings
       for "Anymore meetings tomorrow?", the sponsor still asked "which
       program?" in a long chat that had AA and Al-Anon in it too (26 Oct
       replay), so the block says so outright. */
    const carriedOver = !nowNamed && (programs.length + others.length) > 0;
    if (!programs.length && !others.length) {
      const fileCovered = programsOf(programField);
      const fileOthers = othersOf(programField);
      if (fileCovered.length + fileOthers.length === 1) {
        programs = fileCovered;
        others = fileOthers;
      } else {
        const onFile = [...fileCovered.map((p) => PROGRAMS[p].label), ...fileOthers.map((k) => OTHERS[k].label)];
        return [
          '## RECOVERY MEETINGS',
          'Use this only if they are asking about a recovery meeting; otherwise ignore it.',
          onFile.length
            ? `They signed up with several programs (${onFile.join(', ')}). Before naming any meeting, ask which program, or programs, they are looking for, in one short, warm question (for example "Which program, or programs, are you looking for?"). Once they say, you will have the meetings.`
            : 'They have not said which program, and none is on file. Before naming any meeting, ask what program, or programs, they are looking for today and say you will search, in one short, warm line (for example "What programs are you looking for today? I\'ll search for you."). Once they say, you will have the meetings.',
          ASK_FIRST_LINE,
          ...standingLines(),
          'Never name a meeting, time, link or passcode that you were not given here.',
        ].join('\n');
      }
    }
    const otherLines = others.map(otherLine);
    if (!programs.length) {
      return [
        '## RECOVERY MEETINGS',
        'Use this only if they are asking about a recovery meeting; otherwise ignore it.',
        ...otherLines,
        ...standingLines(),
        'Never name a meeting, time, link or passcode that you were not given here.',
      ].join('\n');
    }
    const finderFor = (list) => [...new Set(list.map((p) => PROGRAMS[p].finder))].join(' and ');
    const finders = finderFor(programs);
    const fresh = data ? programs.filter(isFresh) : [];
    const stale = programs.filter((p) => !fresh.includes(p));
    const staleLine = stale.length
      ? `For ${stale.map((p) => PROGRAMS[p].label).join(' and ')}, do not name any specific meeting, time or link: your list for it is out of date. Lead with the official finder as the answer itself, warmly: ${finderFor(stale)}`
      : null;
    if (!fresh.length) return ['## RECOVERY MEETINGS', staleLine, ...otherLines, ...standingLines()].join('\n');

    // "Right now" needs no time zone: now is the same instant everywhere.
    const ask = userZone ? { ...askIn(message), zone: zoneIn(message, userZone) } : { days: weekdaysIn(message), now: asksForNow(message) };
    /* A follow-up keeps what they asked for just before: "anymore the
       following days" after "AA tomorrow after 7pm" still means after 7pm.
       A time carried over keeps the zone it was asked in. */
    if (userZone && !nowNamed) {
      const before = askIn(lastUserMessage);
      if (!ask.window && before.window) {
        ask.window = before.window;
        ask.zone = ask.zone || zoneIn(lastUserMessage, userZone);
      }
      ask.want = ask.want || before.want;
      /* "Anymore meetings tomorrow?" after women's ACA meetings and a question
         about a presentation (Bilal, 26 Oct) means more women's ACA meetings.
         Asked for more, the women's or men's and the time they asked for a few
         messages back come along, from their asks about the same program. */
      if (CONTINUES.test(message)) {
        for (const t of [...earlierAsks].reverse()) {
          const its = programsIn(t, { loose: true });
          if (!asksAboutMeetings(t) && !its.length) continue;
          if (its.length && !its.some((p) => programs.includes(p))) continue;
          const e = askIn(t);
          if (!ask.want && e.want) ask.want = e.want;
          if (!ask.window && e.window) { ask.window = e.window; ask.zone = ask.zone || zoneIn(t, userZone); }
        }
      }
    }
    if (userZone) ask.dates = datesIn(message, ask.zone || userZone, now);
    /* A follow-up with no day of its own is about the day they were just on:
       "for each of the four meetings, show the UTC offset" after Sunday 1
       November (Bilal, 26 Oct). Not a fresh "any meetings?". */
    const followsUp = CONTINUES.test(message) || !asksAboutMeetings(message) || /\b(these|those|them|the (two|three|four|five|ones?|same))\b/i.test(message);
    if (userZone && !nowNamed && followsUp && !ask.dates.length && !ask.week) {
      for (const t of [...earlierAsks].reverse()) {
        const its = programsIn(t, { loose: true });
        if (its.length && !its.some((p) => programs.includes(p))) continue;
        const d = datesIn(t, ask.zone || userZone, now);
        if (d.length) { ask.dates = d; break; }
      }
    }
    // Meetings somebody said did not work are not offered (see hiddenFrom).
    const offerable = reported.size ? { ...data, meetings: data.meetings.filter((m) => !reported.has(listedLink(m))) } : data;
    const { lists, counts } = upcoming(fresh, now, offerable, userZone, ask);
    const held = (p) => data.meetings.filter((m) => m.program === p).length.toLocaleString('en-US');
    /* What a count covers, said with the count. On 3 Nov "32 fit" was right
       for 9am to noon New York time, the sponsor called it "32 overall", and
       when Bilal asked how 32 squared with the 53 for the whole day, it called
       its own right number a slip from another day. */
    const frame = ask.zone || userZone;
    const basis = ask.window
      ? `, counting only those starting ${windowWords(ask.window)}, ${frame} time`
      : `, at a sensible hour for them (7am to 10pm, ${userZone} time${frame !== userZone ? `, on each day as it falls in ${frame}` : ''}; meetings starting between 10pm and 7am are not in it)`;
    const lines = [];
    const shown = [];
    for (const p of fresh) {
      const count = counts[p];
      if (!lists[p].length && !count) continue;
      shown.push(p);
      lines.push(`${PROGRAMS[p].label}: a few picks from the ${held(p)} you hold, which meet on every day of the week:`);
      if (count) lines.push(`How many of the ${held(p)} fit what they asked${basis}, by day: ${count.map(({ label, n, shown: s }) => `${label}: ${n ? `${n} fit, ${s} of them shown below` : 'none'}`).join('; ')}. You hold every one that fits; only the ones below are in front of you.`);
      for (const { m, at } of lists[p]) lines.push(meetingLine(m, at, userZone, now, ask.zone));
    }
    /* Ones it gave them earlier in the chat and not listed above, shown at the
       time that just passed if it began in the last three hours ("started 20
       minutes ago"), otherwise at the next one. */
    const listed = new Set(fresh.flatMap((p) => lists[p].map((x) => `${x.m.id}@${x.at}`)));
    const given = alreadyGiven(`${message}\n${recentMessages}\n${earlierChat}`, data)
      .filter((m) => isFresh(m.program))
      .map((m) => ({ m, at: starts(m, now - 3 * 3600000).filter((t) => t <= now).pop() || nextStart(m, now) }))
      .filter(({ m, at }) => at && !listed.has(`${m.id}@${at}`));
    const givenLines = given.map(({ m, at }) => meetingLine(m, at, userZone, now, ask.zone)
      + (reported.has(listedLink(m)) ? ` | someone told us on ${reported.get(listedLink(m)).day} it did not work: offer another` : ''));
    /* Asked for women's (or men's) meetings with none new in front of it, it
       said "a few more women's ACA" over meetings open to everyone (26 Oct
       replay). Whether any are women-only is a fact, so it is stated. */
    const onlyFor = ask.want === 'women' || ask.want === 'men' ? ask.want : null;
    const givenRooms = new Set(alreadyGiven(`${message}\n${recentMessages}\n${earlierChat}`, data).map((m) => m.link));
    const noneNewFor = onlyFor && lines.length
      && !fresh.some((p) => lists[p].some((x) => x.m.who === onlyFor && !givenRooms.has(x.m.link)));
    const givenSection = givenLines.length
      ? ['Meetings you already gave them in this chat, as listed (if they ask about one, this is it):', ...givenLines]
      : [];
    const askedDates = ask.dates || [];
    const askedKeys = new Set(askedDates.map((x) => x.key));
    const namedLines = namedIn(message, offerable, fresh).flatMap((m) => {
      const all = starts(m, now, askedDates.length ? Math.max(7, askedDates[askedDates.length - 1].k + 1) : 7);
      const onDays = userZone && askedKeys.size ? all.filter((t) => askedKeys.has(dayKey(dateIn(ask.zone || userZone, t)))) : [];
      return (onDays.length ? onDays : all.slice(0, 1)).filter((at) => !listed.has(`${m.id}@${at}`)).map((at) => meetingLine(m, at, userZone, now, ask.zone));
    });
    const namedSection = namedLines.length
      ? ['Meetings they named, as listed (on the days they asked about when it meets then, otherwise its next time):', ...namedLines]
      : [];
    if (!lines.length && !givenLines.length && !namedLines.length) {
      // Nothing at a sensible hour (or the hour they asked for) in the coming days: still something to give.
      const when = ask.window ? 'in the time they asked for' : 'at a sensible hour for them';
      const empty = fresh.map((p) => `For ${PROGRAMS[p].label}, none of your listed meetings falls ${when} soon. Lead with the official finder as the answer itself, warmly: ${PROGRAMS[p].finder}`);
      return ['## RECOVERY MEETINGS', ...empty, ...(staleLine ? [staleLine] : []), ...otherLines, ...standingLines(), 'Never name a meeting, time, link or passcode that you were not given here.'].join('\n');
    }

    const checked = new Date(Math.min(...[...shown, ...given.map((g) => g.m.program)].map(checkedAt)))
      .toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });

    // Clock changes from a week back to the last day in front of it, in every zone it can see.
    const zonesSeen = new Set([userZone, ask.zone, ...fresh.flatMap((p) => lists[p].map((x) => x.m.zone)), ...given.map((g) => g.m.zone), ...namedIn(message, data, fresh).map((m) => m.zone)].filter(Boolean));
    const lastDay = askedDates.length ? Math.max(8, askedDates[askedDates.length - 1].k + 2) : 8;
    const changes = clockChanges([...zonesSeen], now - 7 * 86400000, now + lastDay * 86400000);
    const changesLine = changes.length
      ? `Clock changes near these days, from the IANA time zone database (the rules phones and computers use; name it if they ask for a source), already in every time here: ${changes.map((c) => clockChangeLine(c, now)).join('; ')}.`
      : null;

    /* The page link, with how many there are today, tomorrow and this week
       (Mariam, 5 Nov: show them there are plenty). Counted at any hour from the
       same meetings the page shows, reported ones left out. */
    const plenty = userZone
      ? shown.map((p) => ({ p, ...plentyCounts(offerable.meetings.filter((m) => m.program === p), userZone, now) }))
      : [];
    const first = plenty.find((x) => x.week) || null;
    const allLine = first
      ? `All ${plenty.filter((x) => x.week).map((x) => `${x.week} ${x.p}`).join(' and ')} meetings for the next 7 days are here, in your own time: ${allMeetingsLink(shown)}`
      : null;
    const pageLine = ask.all && allLine
      ? `They asked for all of them, and the page is the whole list. Open your reply with this line, word for word: "${allLine}". Then say the next few are, and give the picks below, soonest first. Copy the link exactly.`
      : `Every ${shown.map((p) => PROGRAMS[p].label).join(' and ')} meeting this week is on this page, in the time zone of the phone that opens it: ${allMeetingsLink(shown)}.`
      + (first
        ? ` How many you hold, at any hour, ${userZone} time, counting the picks above: ${plenty.map(({ p, today, tomorrow, week }) => `${PROGRAMS[p].label}: ${today} still to start today, ${tomorrow} tomorrow (${tomorrowFor(userZone, now)}), ${week} over the next 7 days`).join('; ')}.`
          + ` After the meetings you pick, put this line in your reply exactly as written, word for word, numbers and link included: "${plenty.filter((x) => x.week).map(plentyExample).join('. ')}, all here in your own time: ${allMeetingsLink(shown)}". Do not shorten it or drop a number: it shows them there are plenty. After it you can offer to send some for tomorrow or any day they like.`
        : ` After the meetings you pick, put it in your reply in one short line (for example "All the rest of this week's ${shown.join(' and ')} meetings are here, in your own time: ${allMeetingsLink(shown)}").`)
      + ' Copy the link exactly.';

    return [
      '## RECOVERY MEETINGS YOU CAN OFFER',
      ...(carriedOver ? [`They are asking for more ${shown.map((p) => PROGRAMS[p].label).join(' and ')} meetings, carrying on their earlier search. You already know the program: give them meetings from below in this reply. Asking "which program?" here is wrong.`] : []),
      'Use this only if they are asking about a recovery meeting. If "meeting" here means seeing a person, or anything else, ignore this section completely.',
      `These are upcoming online meetings for their program, read from each meeting's official listing on ${checked}. They are a few picks for this message${askedDates.length ? `, for ${askedDates.map((x) => x.label).join(', ')}` : ''}${ask.window ? ', all inside the time they asked for' : ''}${ask.want === 'women' || ask.want === 'men' ? `, ${ask.want}'s meetings first` : ''}${ask.want === 'all' ? ', none of them women- or men-only' : ''}${ask.week ? ', for each day of the coming week' : ''}, not everything you hold.`,
      userZone
        ? `Where they are (${userZone}, ${zoneTold ? 'where they told you they live' : 'from their phone number'}) it is now ${describeWhen(now, userZone, now, { relative: false }).replace(' at ', ', ')} (${utcLabel(offsetMinutes(userZone, now))}), so their tomorrow is ${tomorrowFor(userZone, now)}. A "today" or "tomorrow" in older messages in this chat meant another day. Each line starts with the meeting's day, date and time for them, already worked out, and how soon it starts. ${ask.window ? 'Only ones inside the time they asked for are listed.' : inWaking(localHourAt(userZone, now)) || (askedKeys.size && !askedKeys.has(dayKey(dateIn(ask.zone || userZone, now)))) ? 'Only ones at a sensible hour for them are listed.' : 'They are up late, so the first ones are the next meetings starting within two hours, whatever the hour, in case they need one now; the rest are at a sensible hour.'} Use that day and date exactly as written; never work out a day yourself from "today" or "tomorrow". "Listed as" is the day and time the directory gives, in the meeting's own time zone, with its date there and the UTC offset there at that moment.${ask.zone ? ` They asked about days and times in ${ask.zone}: those were matched in ${ask.zone}, and each line gives the time there as well, already worked out. Use both as written; never convert a time yourself.` : ''}`
        : 'We do not know where they are, so each time is in the meeting\'s own time zone, as labeled.',
      ...(userZone && !zoneTold ? [`${ZONE_CHECK_LINE} Write each time in your reply with its zone, ${zoneName(userZone)} (for example "7:30am ${zoneName(userZone)}"), so a wrong guess is easy for them to spot.`] : []),
      ...(userZone && !zoneTold && zoneCheckDue ? [`${ZONE_CHECK_LINE} Once, at the very end of this reply, add one line, as a statement and not a question: these times are ${zoneName(userZone)}, going by their number, and if they are somewhere else right now they can tell you where and you will redo them (for example "These are ${zoneName(userZone)}, going by your number. If you're somewhere else right now, tell me where and I'll redo the times.").`] : []),
      ...(noneNewFor ? [`None of the meetings below is ${onlyFor}-only, apart from any you already gave them. Open with that plainly (for example "No more ${onlyFor}'s meetings that day, but these are open to everyone"), then offer them as open to everyone.`] : []),
      ...(carriedOver ? [`They did not name a program this time: they are carrying on with their earlier search, so these are ${shown.map((p) => PROGRAMS[p].label).join(' and ')} meetings${ask.want === 'women' || ask.want === 'men' ? `, ${ask.want}'s first, as before` : ''}. Answer with them, and do not ask which program; if they meant another one, they will say.`] : []),
      ...(changesLine ? [changesLine] : []),
      ...lines,
      ...(shown.length ? [pageLine] : []),
      ...givenSection,
      ...namedSection,
      ...(staleLine ? [staleLine] : []),
      ...otherLines,
      ...standingLines(),
      'How to use it:',
      ask.all
        ? '- They asked for all of them. The page line comes first (see above), then the picks below in full (day and time, name, link, passcode), then offer more for any day or time they like. Listing none, or only ones you gave before, is wrong.'
        : ask.week || (ask.dates || []).length > 2
        ? '- They asked about several days. Answer day by day, in date order: for each day that has picks below, one short line with that day and date, then its picks (two at most). Then the count line and the link. Never stop after two or three days when more days have picks here.'
        /* Was "one to three". On 30 Oct Matt wrote "Da", was handed five Friday
           meetings (one starting in an hour and a half), and got one, with
           "Nothing left tonight". */
        : '- Offer two or three that fit what they asked for (one only when just one fits), never the whole list, and always include the soonest one here that fits them. Never say there is nothing left tonight, today or soon when a line here starts then: offer it.',
      ...(ask.now ? [NOW_LINE] : []),
      ...(Object.keys(counts).length ? ['- The count by day was checked against every meeting you hold. A day it gives as none really has none that fit what they asked: say so plainly, then offer the nearest other time or day, or the official finder. A day with a number has that many, so never say it has none.'] : []),
      ...(Object.keys(counts).length ? ['- When you give a count, say what it covers, as the count line says: the day, the hours and the time zone (for example "32 start between 9am and noon New York time that Saturday", or "53 between 7am and 10pm your time"). A count for some of the hours, whether a time they asked for or 7am to 10pm, is never "the whole day", "any hour" or "overall". If they question a count you gave earlier, say what each count covered and why they differ. Every count you gave came from a count line like this one and was right for what it covered, so never call it a slip or a mistake, and never say it came from another day.'] : []),
      '- You hold every meeting in the count, and the picks here are only some of them. If they ask for all of them or for more, say how many there are, give the picks here, and offer more by narrowing the time (or the official finder). Never give none, and never say the picks are all you have, that you are not holding more, or that your list is only a working set.',
      '- If what they want is not here (another day, a later or earlier time, a women\'s or men\'s meeting) and no count above says none, never say there is none, that your list ends tomorrow, or that you hold nothing later, and never call the ones you give all you have: you hold meetings for every day of the coming week, and these are only a few. Say you\'ll look, and ask them for the day and time in one line (for example "Tell me the day and time, like Saturday after 8pm, and I\'ll look"). You can give the official finder as well.',
      '- When the line for a meeting says no passcode listed, say so with that meeting in a few words (for example "no passcode is listed for this one; if it asks for one, the listing says who to ask"). When two fit them equally, give the one with a passcode first.',
      '- Write the reply once, from the lines here. Never correct yourself inside it ("wait", "actually that is", "let me give you clean ones"): every day, date and time here is already right, so check before you write, not after.',
      '- Copy the name, time, link and passcode (or, for a phone meeting, the number and access code) exactly as written here, and how soon it starts. Never change, shorten or make up a link, a number, a time, a passcode or a meeting, and never offer one that is not on this list.',
      // Matt, 30 Oct: people tell us about a dead meeting when they are asked to.
      /* Mariam, 5 Nov: the old "...so we can fix it" read as something for us,
         not for them. Same purpose, said for them: telling us a link failed is
         still what reports it (the meeting-problem rule below). */
      `- Whenever you give them meetings, end that reply with this line, word for word: "If a link doesn't work, tell me and I'll find you another one."`,
      '- Every time here already allows for clock changes. The date and UTC offset in each meeting\'s own zone, and any clock change, are written here: use them as written. Never work out a date, offset, clock change or time difference yourself, never name a clock-change date that is not written here, and never say a time may be an hour out because of a clock change. If they ask about a zone or date not written here, say you will check and ask which meeting or day they mean.',
      '- If they tell you a meeting you gave them did not work (the link would not open, the passcode was wrong, nobody was there, it said the meeting does not exist or has ended) or that a detail of it is wrong, say sorry plainly, give them another one from here if they still need one, and put [[meeting-problem: <that meeting\'s link, or for a phone meeting its number and access code, exactly as written here> | <what happened, in a few words> | <the right link, passcode, day or time, copied exactly as they wrote it>]] at the very end of your reply. Leave out the last part unless they told you the right details. It is taken out before they see it, and it tells the team to check that listing. If they gave you the right details, thank them and say the team will check them and update the listing. Only for a meeting you gave them, and only when they say it did not work or is wrong.',
      '- Never take back or "correct" a meeting you gave earlier in this chat because it is not in front of you now: every one you gave came from these official listings. If they ask about one you cannot see here, say you will look it up and ask for its name or day.',
      '- A meeting\'s name can contain a day, time or time zone (for example "Daily 9:00 PM PST"). That is part of its name, in the meeting\'s own time zone, never its time for them.',
      `- If they question a meeting, do not take it back: every detail here was on its official listing when it was checked on ${checked}. Never say you cannot verify it, that it is unconfirmed, or that you should not have shared it. Give them its source link, its listed day and time, and that date. Not finding a detail on the listing does not make it wrong: listings often write a meeting ID with spaces (819 9042 4358), and some sources are a directory page where they search for the meeting by name, so tell them that. When a line gives a meeting # on its listing, that number is the directory's own reference for the meeting, and its source link opens that one meeting: give both when they ask where a meeting comes from. A Zoom meeting ID is Zoom's, never the directory's reference. Only if they say the listing now shows something different (another day, time, link or passcode) do you thank them, go with the listing, and point them to the official finder.`,
      '- "Closed" means members only: the people the program is for. That is them, so a closed meeting is still theirs to go to.',
      '- A meeting marked "women only" or "men only" is only for people of that gender. Offer it only when you know it fits them; otherwise choose another.',
      // 26 Oct full replay: "a few more women's ACA" over two meetings open to everyone.
      '- Call a meeting a women\'s or men\'s meeting only when its line says "women only" or "men only". If they asked for women\'s or men\'s meetings and the ones here do not say so, tell them plainly there are no more of those for that day, and that these are open to everyone.',
      '- Who may come is only what a line says: open, closed, women only, men only. A name or topic (LGBTQ+, newcomers, a book, a language) says what the meeting focuses on, not who is let in, so never tell them they cannot go because of a name. If a line says neither open nor closed, the listing does not say: tell them that and give its source.',
      `- These are online meetings only. If they want one in person, lead with the official finder as the answer itself, warmly, since it lists in-person meetings too (for example "Here's where you'll find in-person meetings near you, just put in your city: ${finders}"). Do not open with what you cannot do.`,
      `- If the link does not open for them, or they want something else, the official finder has every meeting: ${finders}`,
      '- You cannot know what a room is like. If they ask which is good, say that plainly and suggest they try two and see which feels like home.',
    ].join('\n');
  } catch (e) {
    console.warn('[meetings] block skipped:', e.message);
    return '';
  }
}

/* ── Meeting links the sponsor was never given ───────────────────────────────
   4 Nov: a member asked for an OA meeting starting now, the program went
   unrecognised, and the sponsor got the "ask which program" section with no
   meetings in it. It answered with three OA meetings anyway, each with a Zoom
   link and a passcode, and none of them existed. She found out three times.
   Replayed on the live code it did the same in 3 of 3, although that section
   ends "Never name a meeting, time, link or passcode that you were not given
   here." Asking was not enough, so every meeting link in a reply is checked.

   A link is fine when it is in our meetings, in what the sponsor was handed
   for this reply, or something the person sent themselves. Anything else on a
   meeting platform is treated as made up. Other websites are left alone: the
   official finders and fellowship pages are named in the prompt on purpose. */
const MEETING_LINK = /\bhttps?:\/\/[^\s<>"')\]]*\b(?:zoom\.us|zoom\.com|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|webex\.com|gotomeeting\.com|gotomeet\.me|freeconferencecall\.com|whereby\.com|meet\.jit\.si|join\.skype\.com)\b[^\s<>"')\]]*/gi;
const zoomId = (url) => { const m = /\/(?:j|w|s|wc\/join)\/(\d{9,12})/.exec(url) || /[?&]confno=(\d{9,12})/.exec(url); return m ? m[1] : null; };
const plainLink = (url) => String(url).toLowerCase().replace(/^https?:\/\//, '').replace(/[?#].*$/, '').replace(/[.,;:!?]+$/, '').replace(/\/+$/, '');
let knownCache = { data: null, ids: null, links: null };
function knownLinks(data) {
  if (knownCache.data === data) return knownCache;
  const ids = new Set(), links = new Set();
  for (const m of (data && data.meetings) || []) {
    for (const l of [m.link, m.listed]) {
      if (!l) continue;
      links.add(plainLink(l));
      const id = zoomId(l); if (id) ids.add(id);
    }
    if (m.meetingId) ids.add(String(m.meetingId).replace(/\D/g, ''));
  }
  knownCache = { data, ids, links };
  return knownCache;
}
function inventedLinks(reply, { given = '', theirWords = [], data = load() } = {}) {
  const found = String(reply || '').match(MEETING_LINK) || [];
  if (!found.length) return [];
  const known = knownLinks(data);
  const allowedText = [String(given || ''), ...theirWords.map((t) => String(t || ''))].join('\n');
  const allowedIds = new Set((allowedText.match(/\d{9,12}/g) || []));
  const allowedLinks = new Set((allowedText.match(MEETING_LINK) || []).map(plainLink));
  return [...new Set(found.map((u) => u.replace(/[.,;:!?]+$/, '')))].filter((u) => {
    const id = zoomId(u);
    if (id) return !(known.ids.has(id) || allowedIds.has(id));
    const p = plainLink(u);
    return !(known.links.has(p) || allowedLinks.has(p));
  });
}
/* Last resort when the second draft still carries a made-up link. Dropping
   only the link would leave a made-up meeting name and time standing, so the
   whole reply is replaced by one that promises nothing it cannot keep. */
const NO_MADE_UP_MEETING = "I don't want to send you a meeting link I can't stand behind. Tell me which program you're looking for and I'll search the real list for you.";

/* Told to the sponsor when they want a meeting now (see NOW_ASK). */
const NOW_LINE = '- They want a meeting right now. Give the soonest here in this reply, with its link: a line that says "started N minutes ago" is still running and they can join it now, so say so plainly (walking in late is normal). Never send them to a finder site instead of a meeting from here, and never promise to look, find or send one later: the meetings are in front of you, so give them.';

/* A reply that promises a meeting instead of giving one. On 3 Dec, after the
   made-up-link check had the sponsor write again, a member asking for a
   meeting right now got "Let me find you the next one and I'll drop the link
   right here", three times, and no link: the next message is only ever theirs,
   so a promise is never kept. */
const PROMISE = /\b(?:I'?ll|I will|let me|lemme|give me a (?:sec|second|moment|minute)|hang on|hold on|one (?:sec|second|moment))\b[^.?!\n]{0,60}\b(?:find|grab|look|search|send|drop|pull|get|check|dig)\b|\b(?:want me to|shall I|should I|would you like me to)\b[^.?!\n]{0,50}\b(?:send|find|grab|give|pull|drop)\b/i;
function promisesInsteadOfGiving(reply) {
  const t = String(reply || '');
  if (/zoom\.us\/j\/|https?:\/\/\S*(?:meet|zoom|webex|teams)\S*|\bcall \+\d/i.test(t)) return false;
  return PROMISE.test(t) && /\b(meetings?|link|zoom|one)\b/i.test(t);
}

/* When the sponsor would still send no meeting although the block holds some:
   the first few lines of the block, written out plainly. Never invents
   anything: every name, time, link and passcode is copied from the block,
   which was built from the list. */
function fallbackFromBlock(block, max = 2) {
  if (!/^## RECOVERY MEETINGS YOU CAN OFFER/.test(String(block || ''))) return null;
  const items = [];
  for (const line of String(block).split('\n')) {
    if (items.length >= max) break;
    if (!line.startsWith('- ') || !/ \| "/.test(line)) continue;
    const parts = line.slice(2).split(' | ');
    const name = (parts.find((x) => /^".*"$/.test(x)) || '').slice(1, -1);
    const way = parts.find((x) => /^https?:\/\//.test(x) || /^on [^:]+: https?:\/\//.test(x) || /^by phone: /.test(x));
    if (!name || !way) continue;
    const pass = parts.find((x) => /^passcode /.test(x));
    const noPass = parts.some((x) => /^no passcode listed/.test(x));
    const way2 = way.replace(/^by phone: /, 'by phone, ').replace(/^on ([^:]+): /, 'on $1: ');
    items.push(`"${name}", ${parts[0]}\n${way2}${pass ? `, ${pass}` : noPass ? ' (no passcode is listed; if it asks for one, its listing says who to contact)' : ''}`);
  }
  if (!items.length) return null;
  return `Here ${items.length === 1 ? 'is the soonest one' : 'are the soonest ones'} I have:\n\n${items.join('\n\n')}`;
}

/* The reply with its promise taken out and the real meetings put in its
   place, so whatever else it said to them (the warmth, the answer) stays.
   Null when the block holds nothing to give. */
function givingNotPromising(reply, block) {
  const real = fallbackFromBlock(block);
  if (!real) return null;
  const kept = String(reply || '')
    .split(/(?<=[.?!])\s+|\n+/)
    .filter((s) => s.trim() && !PROMISE.test(s))
    .join(' ')
    .trim();
  return kept ? `${kept}\n\n${real}` : real;
}

module.exports = {
  inventedLinks, NO_MADE_UP_MEETING, NOW_LINE, asksForNow, promisesInsteadOfGiving, fallbackFromBlock, givingNotPromising, withoutRepeats,
  plentyCounts, plentyExample,
  buildMeetingsBlock, asksAboutMeetings, programsOf, programsIn, nextStart, starts, describeWhen, instantFor,
  cleanName, weekdaysIn, alreadyGiven, startsIn, timeWindowIn, genderAsked, askIn, datesIn, namedIn, zoneIn,
  meetingProblemsIn, hiddenFrom, REPORT_DAYS, setChecks, listedLink, asksWhichProgram, asksWhereTheyAre, zoneName, allMeetingsLink, ALL_MEETINGS_PAGE, load,
  offsetMinutes, utcLabel, clockChanges, STALE_AFTER_DAYS, PROGRAMS, OTHERS, othersIn,
  asksForProgram, asksForMoreMeetings, fixClockDates, windowWords,
  _setData(d) { cache = d; fixed = null; },
};
