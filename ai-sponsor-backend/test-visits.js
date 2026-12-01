/* Offline tests for visits.js, the cookie-free visit counter. No network, no
   database. Run: node test-visits.js */
const assert = require('assert');
const v = require('./visits');
const { resolveSource } = require('./db');

let passed = 0;
function check(name, fn) {
  try { fn(); passed += 1; console.log('  ok  ' + name); }
  catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; }
}

const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
const DESK = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
const ORIGIN = 'https://getaisponsor.com';
const ping = (body, extra = {}) => v.parseVisit({ body: JSON.stringify(body), origin: ORIGIN, userAgent: PHONE, ...extra }, resolveSource);

console.log('visits: what counts');
check('a WhatsApp link (no referrer) on the homepage = one visit, no source given, phone', () => {
  assert.deepStrictEqual(ping({ p: '/', r: '' }), { path: '/', entry: true, source: 'Direct', campaign: '', device: 'phone' });
});
check('tagged link: utm_source and utm_campaign kept, cleaned', () => {
  const r = ping({ p: '/', r: '', us: 'WhatsApp', uc: 'Students Dec' });
  assert.strictEqual(r.source, 'Whatsapp');
  assert.strictEqual(r.campaign, 'students-dec');
});
check('from Google: source Google', () => assert.strictEqual(ping({ p: '/blog/what-is-an-ai-sponsor/', r: 'www.google.com' }).source, 'Google'));
check('AI tools named the same as on the Google Analytics half of the page', () => {
  assert.strictEqual(ping({ p: '/', r: '', us: 'chatgpt.com' }).source, 'ChatGPT');
  assert.strictEqual(ping({ p: '/', r: 'chatgpt.com' }).source, 'ChatGPT');
  assert.strictEqual(ping({ p: '/', r: 'www.perplexity.ai' }).source, 'Perplexity');
  assert.strictEqual(ping({ p: '/', r: 'claude.ai' }).source, 'Claude');
  assert.strictEqual(ping({ p: '/', r: 'gemini.google.com' }).source, 'Gemini'); // not "Google"
  assert.strictEqual(ping({ p: '/', r: 'copilot.microsoft.com' }).source, 'Copilot');
});
check('moving between our own pages = a page view, not a visit, no source', () => {
  const r = ping({ p: '/ai-sponsor-registration.html', r: 'getaisponsor.com', us: 'x' });
  assert.strictEqual(r.entry, false);
  assert.strictEqual(r.source, '');
  assert.strictEqual(r.campaign, '');
});
check('reload or back button = a page view, not a visit', () => assert.strictEqual(ping({ p: '/', r: '', rl: 1 }).entry, false));
check('computer user agent -> computer', () => assert.strictEqual(ping({ p: '/' }, { userAgent: DESK }).device, 'computer'));
check('same page, two spellings -> one path', () => {
  assert.strictEqual(ping({ p: '/privacy.html' }).path, '/privacy');
  assert.strictEqual(ping({ p: '/privacy' }).path, '/privacy');
  assert.strictEqual(ping({ p: '/blog/index.html' }).path, '/blog/');
  assert.strictEqual(ping({ p: '/index.html' }).path, '/');
});
check('query string and hash never kept in the path', () => assert.strictEqual(ping({ p: '/ai-sponsor-settings.html?token=abc#x' }).path, '/ai-sponsor-settings'));

console.log('visits: what does not count');
check('another site posting to us -> ignored', () => assert.strictEqual(ping({ p: '/' }, { origin: 'https://evil.example' }), null));
check('no origin -> ignored', () => assert.strictEqual(ping({ p: '/' }, { origin: undefined }), null));
check('bots and scripts -> ignored', () => {
  assert.strictEqual(ping({ p: '/' }, { userAgent: 'Googlebot/2.1' }), null);
  assert.strictEqual(ping({ p: '/' }, { userAgent: 'Mozilla/5.0 HeadlessChrome/131.0' }), null);
  assert.strictEqual(ping({ p: '/' }, { userAgent: '' }), null);
});
check('junk bodies and paths -> ignored', () => {
  assert.strictEqual(v.parseVisit({ body: 'not json', origin: ORIGIN, userAgent: PHONE }, resolveSource), null);
  assert.strictEqual(ping({ p: 'http://x.com/' }), null);
  assert.strictEqual(ping({ p: '/<script>' }), null);
  assert.strictEqual(ping({ p: '/' + 'a'.repeat(200) }), null);
});
check('a full referrer address is reduced to nothing, never stored', () => assert.strictEqual(ping({ p: '/', r: 'https://google.com/search?q=x' }).source, 'Direct'));

console.log('visits: abuse guard');
check('60 per address per window, then refused; another address still fine', () => {
  const allow = v.makeLimiter({ perIp: 60, perWindow: 1000, now: () => 0 });
  for (let i = 0; i < 60; i++) assert.strictEqual(allow('1.1.1.1'), true);
  assert.strictEqual(allow('1.1.1.1'), false);
  assert.strictEqual(allow('2.2.2.2'), true);
});
check('window resets after 10 minutes', () => {
  let t = 0;
  const allow = v.makeLimiter({ perIp: 1, now: () => t });
  assert.strictEqual(allow('a'), true);
  assert.strictEqual(allow('a'), false);
  t = 10 * 60 * 1000;
  assert.strictEqual(allow('a'), true);
});
check('client address comes from x-forwarded-for first', () => {
  assert.strictEqual(v.clientIp({ headers: { 'x-forwarded-for': '9.9.9.9, 10.0.0.1' }, ip: '10.0.0.1' }), '9.9.9.9');
  assert.strictEqual(v.clientIp({ headers: {}, ip: '10.0.0.1' }), '10.0.0.1');
});

console.log('visits: summary for the traffic page');
check('last 24h, hourly and weeks add up; weeks end yesterday UTC', () => {
  const now = new Date('2026-12-01T14:30:00Z');
  const rows = [
    { hour: new Date('2026-12-01T14:00:00Z'), path: '/', source: 'Direct', campaign: 'students', device: 'phone', entries: 3, views: 5 },
    { hour: new Date('2026-12-01T14:00:00Z'), path: '/ai-sponsor-registration', source: '', campaign: '', device: 'phone', entries: 0, views: 2 },
    { hour: new Date('2026-12-01T09:00:00Z'), path: '/blog/what-is-an-ai-sponsor/', source: 'Google', campaign: '', device: 'computer', entries: 1, views: 1 },
    { hour: new Date('2026-11-30T10:00:00Z'), path: '/', source: 'Direct', campaign: '', device: 'phone', entries: 2, views: 2 },
    { hour: new Date('2026-11-20T10:00:00Z'), path: '/', source: 'Google', campaign: '', device: 'phone', entries: 4, views: 4 },
    { hour: new Date('2026-12-01T13:00:00Z'), path: '/', source: 'ChatGPT', campaign: '', device: 'phone', entries: 1, views: 2 },
    { hour: new Date('2026-11-29T13:00:00Z'), path: '/', source: 'ChatGPT', campaign: '', device: 'phone', entries: 2, views: 2 },
  ];
  const s = v.summarize(rows, { now, since: '2026-11-20T10:00:00Z' });
  assert.strictEqual(s.last24h.visits, 5);
  assert.strictEqual(s.last24h.views, 10);
  assert.strictEqual(s.last24h.aiVisits, 1);
  assert.deepStrictEqual(s.last24h.bySource, { Direct: 3, Google: 1, ChatGPT: 1 });
  assert.deepStrictEqual(s.last24h.byCampaign, { students: 3 });
  assert.deepStrictEqual(s.last24h.byPage, { Homepage: 4, 'Blog: What is an ai sponsor': 1 });
  assert.strictEqual(s.hourly.length, 4); // 14:00, 13:00 and 09:00 today, 10:00 yesterday
  assert.strictEqual(s.to, '2026-11-30');
  assert.strictEqual(s.visits, 4); // 30 Nov + 29 Nov; today is not in a finished week yet
  assert.strictEqual(s.aiVisits, 2);
  assert.strictEqual(s.previous, 4);
  assert.strictEqual(s.history.length, 8);
  assert.strictEqual(s.since, '2026-11-20T10:00:00.000Z');
});
check('page names in words', () => {
  assert.strictEqual(v.pageWords('/'), 'Homepage');
  assert.strictEqual(v.pageWords('/ai-sponsor-registration'), 'Sign-up page');
  assert.strictEqual(v.pageWords('/blog/'), 'Blog home');
  assert.strictEqual(v.pageWords('/blog/what-is-debtors-anonymous/'), 'Blog: What is debtors anonymous');
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
