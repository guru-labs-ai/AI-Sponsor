/* Offline tests for ga4data.js (GA4 read back) and gsc.js week history.
   No network: fetch is replaced with canned Google responses, and the key is a
   throwaway RSA key generated here. Run: node test-ga4data.js */
const assert = require('assert');
const crypto = require('crypto');

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed += 1; console.log('  ok  ' + name); }
  catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; }
}

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = JSON.stringify({ client_email: 'test@example.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });

function fresh(env) {
  for (const k of ['GA4_PROPERTY_ID', 'GA4_SERVICE_ACCOUNT_JSON', 'GSC_SERVICE_ACCOUNT_JSON']) delete process.env[k];
  Object.assign(process.env, env);
  delete require.cache[require.resolve('./ga4data')];
  return require('./ga4data');
}

(async () => {
  console.log('ga4data: setup states');
  await check('no key -> off with a reason, weekly() null', () => {
    const m = fresh({});
    assert.strictEqual(m.enabled(), false);
    assert.match(m.setupGap(), /Google key/);
  });
  await check('measurement id instead of property number -> off, says so', () => {
    const m = fresh({ GSC_SERVICE_ACCOUNT_JSON: KEY, GA4_PROPERTY_ID: 'G-S6Y7JPLC0G' });
    assert.strictEqual(m.enabled(), false);
    assert.match(m.setupGap(), /property number, not the G- measurement id/);
  });
  await check('key + numeric id -> on (properties/ prefix accepted)', () => {
    const m = fresh({ GSC_SERVICE_ACCOUNT_JSON: KEY, GA4_PROPERTY_ID: 'properties/123456789' });
    assert.strictEqual(m.enabled(), true);
    assert.strictEqual(m._internals.propertyId(), '123456789');
  });
  await check('weekly() is null when off', async () => {
    const m = fresh({});
    assert.strictEqual(await m.weekly(), null);
  });

  console.log('ga4data: labels');
  const m = fresh({ GSC_SERVICE_ACCOUNT_JSON: KEY, GA4_PROPERTY_ID: '123456789' });
  const { aiTool, sourceLabel, weekBlocks } = m._internals;
  await check('AI tools recognised', () => {
    assert.strictEqual(aiTool('chatgpt.com'), 'ChatGPT');
    assert.strictEqual(aiTool('chat.openai.com'), 'ChatGPT');
    assert.strictEqual(aiTool('perplexity.ai'), 'Perplexity');
    assert.strictEqual(aiTool('www.perplexity.ai'), 'Perplexity');
    assert.strictEqual(aiTool('claude.ai'), 'Claude');
    assert.strictEqual(aiTool('gemini.google.com'), 'Gemini');
    assert.strictEqual(aiTool('copilot.microsoft.com'), 'Copilot');
    assert.strictEqual(aiTool('google'), null);
    assert.strictEqual(aiTool('notchatgpt.com.evil'), null);
  });
  await check('the RE2 filter matches the same tools as the JS list', () => {
    const re = new RegExp('^' + m._internals.AI_SOURCE_RE2 + '$', 'i');
    for (const s of ['chatgpt.com', 'perplexity.ai', 'www.perplexity.ai', 'claude.ai', 'gemini.google.com', 'copilot.microsoft.com']) assert.ok(re.test(s), s);
    for (const s of ['google', 'facebook.com', '(direct)']) assert.ok(!re.test(s), s);
  });
  await check('plain sources in words', () => {
    assert.strictEqual(sourceLabel('(direct)'), 'No source given');
    assert.strictEqual(sourceLabel('google'), 'Google');
    assert.strictEqual(sourceLabel('l.facebook.com'), 'Facebook');
    assert.strictEqual(sourceLabel('t.co'), 'X/Twitter');
    assert.strictEqual(sourceLabel('newsletter.example'), 'newsletter.example');
    assert.strictEqual(sourceLabel('checkout.stripe.com'), 'Back from Stripe checkout');
  });
  await check('week blocks: 8 rolling weeks, newest last, days land in the right block', () => {
    const end = new Date(Date.UTC(2026, 10, 27)); // 27 Nov
    const rows = [
      { dims: ['20261127'], mets: [5] }, { dims: ['20261121'], mets: [2] }, // newest block 21-27
      { dims: ['20261120'], mets: [3] },                                   // block 14-20
      { dims: ['20261003'], mets: [9] },                                   // block 3-9 Oct (oldest)
      { dims: ['20261002'], mets: [100] },                                 // before the window: ignored
    ];
    const b = weekBlocks(rows, end, 8);
    assert.strictEqual(b.length, 8);
    assert.deepStrictEqual([b[7].from, b[7].to, b[7].n], ['2026-11-21', '2026-11-27', 7]);
    assert.deepStrictEqual([b[6].from, b[6].to, b[6].n], ['2026-11-14', '2026-11-20', 3]);
    assert.deepStrictEqual([b[0].from, b[0].n], ['2026-10-03', 9]);
  });

  console.log('ga4data: weekly() with canned Google answers');
  const calls = [];
  global.fetch = async (url, opts) => {
    if (String(url).includes('oauth2.googleapis.com')) {
      return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
    }
    const body = JSON.parse(opts.body);
    calls.push(body);
    assert.ok(String(url).endsWith('/properties/123456789:runReport'), 'right endpoint');
    const dim = body.dimensions && body.dimensions.map((d) => d.name).join(',');
    const ai = body.dimensionFilter && body.dimensionFilter.filter.fieldName === 'sessionSource';
    const blog = body.dimensionFilter && body.dimensionFilter.filter.fieldName === 'pagePath';
    const row = (dims, mets) => ({ dimensionValues: dims.map((v) => ({ value: v })), metricValues: mets.map((v) => ({ value: String(v) })) });
    let rows = [];
    if (!dim && !body.dimensionFilter) rows = [row([], body.dateRanges[0].startDate === '2026-11-21' ? [40, 30, 90] : [20, 15, 50])];
    else if (!dim && blog) rows = [row([], [4])];
    else if (dim === 'sessionSource' && ai) rows = body.dateRanges[0].startDate === '2026-11-21' ? [row(['chatgpt.com'], [3]), row(['perplexity.ai'], [1])] : [row(['chatgpt.com'], [1])];
    else if (dim === 'sessionSource') rows = [row(['(direct)'], [20]), row(['google'], [10]), row(['chatgpt.com'], [3]), row(['l.facebook.com'], [2]), row(['facebook.com'], [1])];
    else if (dim === 'pagePath,pageTitle') rows = [
      row(['/blog/what-does-a-12-step-sponsor-do/', 'What does a 12-step sponsor do? | AI Sponsor'], [6, 5]),
      row(['/blog/what-does-a-12-step-sponsor-do/?lang=de', 'Was macht ein Sponsor? | AI Sponsor'], [1, 1]),
      row(['/blog/', 'The Blog | AI Sponsor'], [3, 3]),
      row(['/blog/what-is-underearners-anonymous/', 'What is Underearners Anonymous (UA)? | AI Sponsor'], [2, 2]),
    ];
    else if (dim === 'landingPage') rows = [row(['/'], [15]), row(['/blog/what-is-underearners-anonymous/'], [5]), row(['(not set)'], [1])];
    else if (dim === 'date') rows = [row(['20261127'], [ai ? 2 : blog ? 3 : 10]), row(['20261115'], [ai ? 1 : blog ? 1 : 4])];
    return { ok: true, json: async () => ({ rows }) };
  };
  const d = await m.weekly({ now: new Date(Date.UTC(2026, 10, 28, 15)) });
  await check('week ends yesterday and the previous week is the 7 days before', () => {
    assert.deepStrictEqual([d.from, d.to], ['2026-11-21', '2026-11-27']);
    assert.deepStrictEqual([d.previous.from, d.previous.to], ['2026-11-14', '2026-11-20']);
  });
  await check('totals', () => {
    assert.deepStrictEqual([d.sessions, d.users, d.pageViews], [40, 30, 90]);
    assert.deepStrictEqual([d.previous.sessions, d.previous.users, d.previous.pageViews], [20, 15, 50]);
  });
  await check('sources merged by label (two Facebook hosts become one row)', () => {
    const fb = d.sources.find((x) => x.source === 'Facebook');
    assert.strictEqual(fb.sessions, 3);
    assert.strictEqual(d.sources[0].source, 'No source given');
    assert.ok(d.sources.find((x) => x.source === 'ChatGPT'));
  });
  await check('AI tools: this week vs last', () => {
    assert.strictEqual(d.ai.sessions, 4);
    assert.strictEqual(d.ai.previous, 1);
    assert.deepStrictEqual(d.ai.tools[0], { tool: 'ChatGPT', sessions: 3, previous: 1 });
  });
  await check('blog posts: one row per post, ?lang merged, blog home left out, English title kept', () => {
    assert.strictEqual(d.blog.posts.length, 2);
    assert.deepStrictEqual([d.blog.posts[0].path, d.blog.posts[0].views], ['/blog/what-does-a-12-step-sponsor-do/', 7]);
    assert.strictEqual(d.blog.posts[0].page, 'Blog: What does a 12-step sponsor do?');
    assert.strictEqual(d.blog.views, 12); // all /blog/ views including the blog home
    assert.strictEqual(d.blog.previous, 4);
  });
  await check('landing pages in words', () => {
    assert.deepStrictEqual(d.landing.map((x) => x.page), ['Homepage', 'Blog: What is underearners anonymous', 'Not recorded']);
  });
  await check('history: 8 weeks, newest equals this week', () => {
    assert.strictEqual(d.history.length, 8);
    const last = d.history[7];
    assert.deepStrictEqual([last.from, last.to, last.visits, last.aiVisits, last.blogViews], ['2026-11-21', '2026-11-27', 10, 2, 3]);
    assert.strictEqual(d.history[6].visits, 4);
  });
  await check('a second call inside the hour is served from cache (no new requests)', async () => {
    const before = calls.length;
    await m.weekly({ now: new Date(Date.UTC(2026, 10, 28, 15, 30)) });
    assert.strictEqual(calls.length, before);
  });

  console.log('ga4data: Google says no');
  const m2 = fresh({ GSC_SERVICE_ACCOUNT_JSON: KEY, GA4_PROPERTY_ID: '999' });
  global.fetch = async (url) => {
    if (String(url).includes('oauth2.googleapis.com')) return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
    return { ok: false, status: 403, json: async () => ({ error: { message: 'denied' } }) };
  };
  let err = null;
  try { await m2.weekly({ now: new Date(Date.UTC(2026, 10, 28)) }); } catch (e) { err = e; }
  await check('403 explains the setup step in words', () => {
    assert.ok(err);
    assert.match(err.message, /not a Viewer on the GA4 property/);
  });

  console.log('gsc: week history');
  delete require.cache[require.resolve('./gsc')];
  const gsc = require('./gsc');
  await check('8 blocks ending on the settled day, clicks and impressions summed', () => {
    const end = new Date(Date.UTC(2026, 10, 25));
    const h = gsc._internals.weekHistory([
      { keys: ['2026-11-25'], clicks: 2, impressions: 30 },
      { keys: ['2026-11-19'], clicks: 1, impressions: 10 },
      { keys: ['2026-11-18'], clicks: 4, impressions: 40 },
    ], end);
    assert.strictEqual(h.length, 8);
    assert.deepStrictEqual([h[7].from, h[7].to, h[7].clicks, h[7].impressions], ['2026-11-19', '2026-11-25', 3, 40]);
    assert.deepStrictEqual([h[6].clicks, h[6].impressions], [4, 40]);
  });

  console.log(`\n${passed} checks passed${process.exitCode ? ', some FAILED' : ''}`);
})();
