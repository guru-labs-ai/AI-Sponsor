/* ─── Google Analytics 4, read back: visits, blog reads, AI tools ────────────
   Matt, 27-28 Nov 2026 (#ai-sponsor): "add the seo / aeo traffic data to the
   northstar so i can see what kinds of keywords people are coming in from
   search queries and what posts etc they're reading", then "centralize all
   that data also in the north star dash ... i'd like to check that weekly".

   ga4.js only ever SENDS one event (the day-31 purchase). This module READS:
   how many visits the site had, where they came from (including links inside
   ChatGPT, Perplexity, Claude, Gemini and Copilot answers), which blog posts
   were read and which page people arrived on. Search terms are not here:
   GA4 never sees them; gsc.js reads those from Search Console.

   Totals only. GA4's Data API reports counts per page, per source and per day,
   never a person, so nothing here can name anybody.

   Read only. The same Google Cloud service account as Search Console is added
   to the GA4 property as a Viewer, and two values are set on Render:
     GA4_PROPERTY_ID          the property's NUMBER (Admin > Property details),
                              not the G-S6Y7JPLC0G measurement id
     GSC_SERVICE_ACCOUNT_JSON the key file, already used by gsc.js
                              (GA4_SERVICE_ACCOUNT_JSON wins if set, for a
                              separate key)
   Either one missing and weekly() returns null: the page says "not connected"
   instead of showing a zero that would read as "nobody came".
   No new package: the token is a JWT signed with Node's own crypto.
──────────────────────────────────────────────────────────────────────────── */

const crypto = require('crypto');
const { pageLabel } = require('./db');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
const CACHE_MS = 60 * 60 * 1000; // an hour: fresh enough for a weekly view, light on quota
const HISTORY_WEEKS = 8;

/* Links inside AI assistants' answers. ChatGPT tags its links with
   utm_source=chatgpt.com, so those arrive under that source even when the
   browser hides the referrer. Matched on GA4's sessionSource. */
const AI_TOOLS = [
  [/(^|\.)(chatgpt\.com|chat\.openai\.com|openai\.com)$/, 'ChatGPT'],
  [/(^|\.)perplexity\.ai$/, 'Perplexity'],
  [/(^|\.)claude\.ai$/, 'Claude'],
  [/(^|\.)(gemini\.google\.com|bard\.google\.com)$/, 'Gemini'],
  [/(^|\.)copilot\.microsoft\.com$/, 'Copilot'],
  [/(^|\.)meta\.ai$/, 'Meta AI'],
  [/(^|\.)you\.com$/, 'You.com'],
  [/(^|\.)poe\.com$/, 'Poe'],
];
// The same list as one RE2 pattern, for GA4's own filter (FULL_REGEXP, so it
// must match the whole source value).
const AI_SOURCE_RE2 = '(.*\\.)?(chatgpt\\.com|chat\\.openai\\.com|openai\\.com|perplexity\\.ai|claude\\.ai|gemini\\.google\\.com|bard\\.google\\.com|copilot\\.microsoft\\.com|meta\\.ai|you\\.com|poe\\.com)';

/* GA4's raw source values, said the way the North Star already says them. */
const SOURCE_NAMES = [
  [/^\(direct\)$/, 'No source given'],
  [/^\(not set\)$/, 'Not recorded'],
  [/(^|\.)google(\.[a-z.]+)?$/, 'Google'],
  [/(^|\.)bing\.com$/, 'Bing'],
  [/(^|\.)duckduckgo\.com$/, 'DuckDuckGo'],
  [/(^|\.)yahoo\.com$/, 'Yahoo'],
  [/(^|\.)(facebook\.com|fb\.com|m\.facebook\.com|l\.facebook\.com|lm\.facebook\.com)$/, 'Facebook'],
  [/(^|\.)instagram\.com$/, 'Instagram'],
  [/(^|\.)(t\.co|x\.com|twitter\.com)$/, 'X/Twitter'],
  [/(^|\.)reddit\.com$/, 'Reddit'],
  [/(^|\.)linkedin\.com$/, 'LinkedIn'],
  [/(^|\.)youtube\.com$/, 'YouTube'],
  [/(^|\.)whatsapp\.com$/, 'WhatsApp'],
  [/(^|\.)github\.com$/, 'GitHub'],
  // Coming back from the payment page is a return, not a new source of visitors.
  [/(^|\.)stripe\.com$/, 'Back from Stripe checkout'],
];

let tokenCache = { token: null, exp: 0 };
let weekCache = { at: 0, key: '', data: null };

function credentials() {
  const raw = (process.env.GA4_SERVICE_ACCOUNT_JSON || process.env.GSC_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) return null;
  try {
    const text = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    const key = JSON.parse(text);
    return key.client_email && key.private_key ? key : null;
  } catch (e) {
    console.warn('[ga4data] the service account key is set but is not a readable key file');
    return null;
  }
}

function propertyId() {
  const id = String(process.env.GA4_PROPERTY_ID || '').trim().replace(/^properties\//, '');
  // The number only. A "G-..." measurement id here is the most likely mix-up,
  // and sending it would only produce a confusing 404 from Google.
  return /^\d+$/.test(id) ? id : null;
}

function enabled() {
  return Boolean(credentials() && propertyId());
}

/* Why it is off, in words for the page. null when it is on. */
function setupGap() {
  if (!credentials()) return 'the Google key is not on the server yet';
  if (!propertyId()) {
    return process.env.GA4_PROPERTY_ID
      ? 'GA4_PROPERTY_ID must be the property number, not the G- measurement id'
      : 'the GA4 property number is not on the server yet';
  }
  return null;
}

const b64url = (buf) => Buffer.from(buf).toString('base64')
  .replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

async function accessToken(key) {
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache.token && tokenCache.exp - 60 > now) return tokenCache.token;
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: key.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600,
  }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${claim}`);
  const jwt = `${header}.${claim}.${b64url(signer.sign(key.private_key))}`;
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt,
    }).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(`Google refused the key: ${body.error_description || body.error || res.status}`);
  }
  tokenCache = { token: body.access_token, exp: now + (body.expires_in || 3600) };
  return tokenCache.token;
}

async function runReport(token, request) {
  const url = `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId()}:runReport`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    /* 403 is the setup step nobody remembers: the service account was never
       added to the GA4 property. Said in those words, not as a stack trace. */
    const why = res.status === 403
      ? 'the service account is not a Viewer on the GA4 property (or the Analytics Data API is not enabled)'
      : (body.error && body.error.message) || `HTTP ${res.status}`;
    throw new Error(`Google Analytics: ${why}`);
  }
  return body.rows || [];
}

// rows -> [{ dims: [...], mets: [numbers] }]
function flatten(rows) {
  return (rows || []).map((r) => ({
    dims: (r.dimensionValues || []).map((d) => d.value),
    mets: (r.metricValues || []).map((m) => Number(m.value) || 0),
  }));
}

const ymd = (d) => d.toISOString().slice(0, 10);
function windowEnding(end, days) {
  const to = new Date(end);
  const from = new Date(end);
  from.setUTCDate(from.getUTCDate() - (days - 1));
  return { from: ymd(from), to: ymd(to) };
}

function aiTool(source) {
  const s = String(source || '').toLowerCase();
  for (const [re, name] of AI_TOOLS) if (re.test(s)) return name;
  return null;
}
function sourceLabel(source) {
  const s = String(source || '').toLowerCase();
  const tool = aiTool(s);
  if (tool) return tool;
  for (const [re, name] of SOURCE_NAMES) if (re.test(s)) return name;
  return s || 'Not recorded';
}

const AI_FILTER = {
  filter: { fieldName: 'sessionSource', stringFilter: { matchType: 'FULL_REGEXP', value: AI_SOURCE_RE2, caseSensitive: false } },
};
const BLOG_FILTER = {
  filter: { fieldName: 'pagePath', stringFilter: { matchType: 'BEGINS_WITH', value: '/blog/' } },
};

/* Days -> the same rolling 7-day blocks as "this week", oldest first, so the
   week-by-week row for "this week" is the same number as the card above it. */
function weekBlocks(dailyRows, end, weeks) {
  const blocks = [];
  for (let w = weeks - 1; w >= 0; w--) {
    const blockEnd = new Date(end);
    blockEnd.setUTCDate(blockEnd.getUTCDate() - 7 * w);
    blocks.push({ ...windowEnding(blockEnd, 7), n: 0 });
  }
  for (const r of dailyRows) {
    const raw = r.dims[0] || ''; // GA4 'date' is YYYYMMDD
    const day = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
    const b = blocks.find((x) => day >= x.from && day <= x.to);
    if (b) b.n += r.mets[0];
  }
  return blocks;
}

/* The last seven complete days (ending yesterday, UTC), the seven before them,
   and eight weeks of history. GA4 can still add a few late hits to the last
   day or two, which the page says. */
async function weekly({ now = new Date() } = {}) {
  if (!enabled()) return null;
  const key = credentials();

  const end = new Date(now);
  end.setUTCHours(0, 0, 0, 0);
  end.setUTCDate(end.getUTCDate() - 1);
  const week = windowEnding(end, 7);
  const prevEnd = new Date(end);
  prevEnd.setUTCDate(prevEnd.getUTCDate() - 7);
  const prev = windowEnding(prevEnd, 7);
  const histStart = new Date(end);
  histStart.setUTCDate(histStart.getUTCDate() - (7 * HISTORY_WEEKS - 1));

  const cacheKey = `${week.from}:${week.to}`;
  if (weekCache.data && weekCache.key === cacheKey && Date.now() - weekCache.at < CACHE_MS) {
    return weekCache.data;
  }

  const token = await accessToken(key);
  const range = (w) => [{ startDate: w.from, endDate: w.to }];
  const hist = [{ startDate: ymd(histStart), endDate: week.to }];
  const TOTALS = [{ name: 'sessions' }, { name: 'activeUsers' }, { name: 'screenPageViews' }];
  const bySessions = [{ metric: { metricName: 'sessions' }, desc: true }];
  const byViews = [{ metric: { metricName: 'screenPageViews' }, desc: true }];
  const byDate = [{ dimension: { dimensionName: 'date' } }];

  const [total, before, sources, aiNow, aiBefore, blog, blogBefore, landing, histAll, histAi, histBlog] = await Promise.all([
    runReport(token, { dateRanges: range(week), metrics: TOTALS }),
    runReport(token, { dateRanges: range(prev), metrics: TOTALS }),
    runReport(token, { dateRanges: range(week), dimensions: [{ name: 'sessionSource' }], metrics: [{ name: 'sessions' }], orderBys: bySessions, limit: 50 }),
    runReport(token, { dateRanges: range(week), dimensions: [{ name: 'sessionSource' }], metrics: [{ name: 'sessions' }], dimensionFilter: AI_FILTER, limit: 50 }),
    runReport(token, { dateRanges: range(prev), dimensions: [{ name: 'sessionSource' }], metrics: [{ name: 'sessions' }], dimensionFilter: AI_FILTER, limit: 50 }),
    runReport(token, { dateRanges: range(week), dimensions: [{ name: 'pagePath' }, { name: 'pageTitle' }], metrics: [{ name: 'screenPageViews' }, { name: 'activeUsers' }], dimensionFilter: BLOG_FILTER, orderBys: byViews, limit: 50 }),
    runReport(token, { dateRanges: range(prev), metrics: [{ name: 'screenPageViews' }], dimensionFilter: BLOG_FILTER }),
    runReport(token, { dateRanges: range(week), dimensions: [{ name: 'landingPage' }], metrics: [{ name: 'sessions' }], orderBys: bySessions, limit: 25 }),
    runReport(token, { dateRanges: hist, dimensions: [{ name: 'date' }], metrics: [{ name: 'sessions' }], orderBys: byDate, limit: 400 }),
    runReport(token, { dateRanges: hist, dimensions: [{ name: 'date' }], metrics: [{ name: 'sessions' }], dimensionFilter: AI_FILTER, orderBys: byDate, limit: 400 }),
    runReport(token, { dateRanges: hist, dimensions: [{ name: 'date' }], metrics: [{ name: 'screenPageViews' }], dimensionFilter: BLOG_FILTER, orderBys: byDate, limit: 400 }),
  ].map((p) => p.then(flatten)));

  const sum = (rows) => ({
    sessions: rows[0] ? rows[0].mets[0] : 0,
    users: rows[0] ? rows[0].mets[1] : 0,
    pageViews: rows[0] ? rows[0].mets[2] : 0,
  });

  // Several raw sources can share one label (l.facebook.com and facebook.com).
  const merged = new Map();
  for (const r of sources) {
    const label = sourceLabel(r.dims[0]);
    merged.set(label, (merged.get(label) || 0) + r.mets[0]);
  }
  const toolTotals = (rows) => {
    const m = new Map();
    for (const r of rows) {
      const tool = aiTool(r.dims[0]);
      if (tool) m.set(tool, (m.get(tool) || 0) + r.mets[0]);
    }
    return m;
  };
  const toolsNow = toolTotals(aiNow);
  const toolsBefore = toolTotals(aiBefore);
  const total2 = (m) => [...m.values()].reduce((a, b) => a + b, 0);

  // One row per post: the same page can arrive with ?lang= or a stray slash.
  const posts = new Map();
  for (const r of blog) {
    const path = String(r.dims[0] || '').split('?')[0].replace(/\/?(index\.html)?$/, '/');
    if (path === '/blog/') continue; // the blog home is a page, not a post
    const cur = posts.get(path) || { path, page: pageLabel(path, r.dims[1]) || path, views: 0, readers: 0 };
    cur.views += r.mets[0];
    cur.readers += r.mets[1]; // summed across title variants: a ceiling, said on the page
    posts.set(path, cur);
  }
  const landingMerged = new Map();
  for (const r of landing) {
    const path = String(r.dims[0] || '').split('?')[0] || '/';
    const label = path === '(not set)' ? 'Not recorded' : (pageLabel(path) || path);
    landingMerged.set(label, (landingMerged.get(label) || 0) + r.mets[0]);
  }
  const blogViewsNow = blog.reduce((a, r) => a + r.mets[0], 0);

  const allW = weekBlocks(histAll, end, HISTORY_WEEKS);
  const aiW = weekBlocks(histAi, end, HISTORY_WEEKS);
  const blogW = weekBlocks(histBlog, end, HISTORY_WEEKS);

  const data = {
    from: week.from,
    to: week.to,
    ...sum(total),
    previous: { from: prev.from, to: prev.to, ...sum(before) },
    sources: [...merged.entries()].map(([source, sessions]) => ({ source, sessions }))
      .sort((a, b) => b.sessions - a.sessions).slice(0, 12),
    ai: {
      sessions: total2(toolsNow),
      previous: total2(toolsBefore),
      tools: [...toolsNow.entries()].map(([tool, sessions]) => ({ tool, sessions, previous: toolsBefore.get(tool) || 0 }))
        .sort((a, b) => b.sessions - a.sessions),
    },
    blog: {
      views: blogViewsNow,
      previous: blogBefore[0] ? blogBefore[0].mets[0] : 0,
      posts: [...posts.values()].sort((a, b) => b.views - a.views).slice(0, 15),
    },
    landing: [...landingMerged.entries()].map(([page, sessions]) => ({ page, sessions }))
      .sort((a, b) => b.sessions - a.sessions).slice(0, 10),
    history: allW.map((w, i) => ({ from: w.from, to: w.to, visits: w.n, aiVisits: aiW[i].n, blogViews: blogW[i].n })),
  };
  weekCache = { at: Date.now(), key: cacheKey, data };
  return data;
}

module.exports = {
  weekly, enabled, setupGap,
  _internals: { aiTool, sourceLabel, weekBlocks, flatten, windowEnding, propertyId, credentials, AI_SOURCE_RE2 },
};
