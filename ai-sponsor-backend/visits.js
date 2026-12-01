/* ─── Our own visit counter, no cookies (Mariam, 1 Dec 2026) ────────────────
   "count people even if they dont accept cookies". Google Analytics only
   counts people who tap Accept on the cookie banner, so on the day she shared
   the site with a group of students it showed one visit. This counts every
   page load on the marketing pages, whatever the banner choice.

   What reaches us, from cookie-consent.js on the page: the page's path, the
   NAME of the site the visitor came from (google.com, never the full address),
   and the utm_source / utm_campaign tags if the link had them. The server adds
   phone or computer from the browser's own description and then forgets it.
   Saved: totals per hour per page, source, tag and device. Never an IP address,
   a cookie, a browser id or anything stored on the visitor's device, so no
   visit can be tied to a person or to another visit.

   A "visit" is a page load that arrived from outside the site (another site, a
   link in WhatsApp, a typed address). Moving between our own pages, a reload
   or the back button counts as a page view, not as another visit. The same
   person opening the link twice on different days is two visits: without an
   id nobody can tell them apart, and that is the point.

   This file is pure (no database, no network) so test-visits.js can run it. */

// AI tools are named by the SAME rule the Google Analytics half of the
// traffic page uses, so "ChatGPT" means the same thing in both places.
// ChatGPT tags its links utm_source=chatgpt.com, which would otherwise read
// as a source called "Chatgpt.com"; Gemini lives on google.com, which would
// otherwise read as a Google search.
const { aiTool } = require('./ga4data')._internals;
const AI_NAMES = new Set(['ChatGPT', 'Perplexity', 'Claude', 'Gemini', 'Copilot', 'Meta AI', 'You.com', 'Poe']);

const SITE_HOSTS = new Set(['getaisponsor.com', 'www.getaisponsor.com']);
const ALLOWED_ORIGINS = new Set(['https://getaisponsor.com', 'https://www.getaisponsor.com']);

// Crawlers, link previews and scripts. Real crawlers rarely run the page's
// JavaScript at all, this catches the ones that do.
const NOT_A_PERSON = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|python|curl|wget|node-fetch|axios|go-http/i;

function cleanTag(v) {
  const s = String(v || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return s.slice(0, 40);
}

/* /privacy and /privacy.html are the same page on GitHub Pages, and so are
   /blog/ and /blog/index.html. One key per page, or one page shows as two. */
function cleanPath(p) {
  let s = String(p || '').split(/[?#]/)[0].trim().toLowerCase();
  if (!s.startsWith('/') || s.length > 120 || !/^[a-z0-9\-_./]+$/.test(s) || s.includes('..')) return null;
  s = s.replace(/\/index\.html$/, '/').replace(/\.html$/, '');
  return s;
}

function cleanHost(h) {
  const s = String(h || '').trim().toLowerCase();
  if (!s) return '';
  if (s.length > 100 || !/^[a-z0-9.-]+$/.test(s)) return '';
  return s;
}

function deviceOf(ua) {
  return /Mobi|Android|iPhone|iPad|iPod/i.test(String(ua || '')) ? 'phone' : 'computer';
}

/* Turns one ping into the row we count, or null when it should not count.
   resolveSource is db.resolveSource, passed in so sign-ups and visits name a
   source by the same rule. */
function parseVisit({ body, origin, userAgent }, resolveSource) {
  if (!ALLOWED_ORIGINS.has(String(origin || ''))) return null;
  if (!userAgent || NOT_A_PERSON.test(userAgent)) return null;
  let b = body;
  if (typeof b === 'string') {
    try { b = JSON.parse(b); } catch (e) { return null; }
  }
  if (!b || typeof b !== 'object') return null;
  const path = cleanPath(b.p);
  if (!path) return null;
  const host = cleanHost(b.r);
  const fromOutside = !SITE_HOSTS.has(host);
  const entry = fromOutside && !b.rl;
  const utmSource = cleanTag(b.us);
  return {
    path,
    entry,
    // Only an arrival has a source; a page view inside the site has none.
    source: entry ? (aiTool(utmSource) || aiTool(host) || resolveSource({ utmSource, referrer: host, landing: path })) : '',
    campaign: entry ? cleanTag(b.uc) : '',
    device: deviceOf(userAgent),
  };
}

/* Abuse guard, in memory only: at most PER_IP pings per address per window,
   and at most PER_WINDOW pings in total. The address is held for one window
   (10 minutes) and never written anywhere. */
function makeLimiter({ perIp = 60, perWindow = 5000, windowMs = 10 * 60 * 1000, now = () => Date.now() } = {}) {
  let start = now();
  let total = 0;
  let seen = new Map();
  return function allow(ip) {
    if (now() - start >= windowMs) { start = now(); total = 0; seen = new Map(); }
    if (total >= perWindow) return false;
    const key = String(ip || '?');
    const n = (seen.get(key) || 0) + 1;
    if (n > perIp) return false;
    seen.set(key, n);
    total += 1;
    return true;
  };
}

/* The visitor's own address, for the limiter only. Render puts it first in
   x-forwarded-for; req.ip alone would be Render's proxy, the same for all. */
function clientIp(req) {
  const fwd = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  return fwd || req.ip || '';
}

/* Page path to words for the dashboard. */
const PAGE_WORDS = [
  [/^\/$/, 'Homepage'],
  [/^\/ai-sponsor-registration$/, 'Sign-up page'],
  [/^\/blog\/?$/, 'Blog home'],
  [/^\/meetings$/, 'Meetings page'],
  [/^\/privacy$/, 'Privacy page'],
  [/^\/terms$/, 'Terms page'],
];
function pageWords(path) {
  for (const [re, name] of PAGE_WORDS) if (re.test(path)) return name;
  const post = /^\/blog\/([a-z0-9-]+)\/?$/.exec(path);
  if (post) {
    const words = post[1].replace(/-/g, ' ');
    return 'Blog: ' + words.charAt(0).toUpperCase() + words.slice(1);
  }
  return path;
}

/* Rows from site_visits (one per hour, page, source, tag, device) into what
   the traffic page shows: the last 48 hours hour by hour, the last 24 hours by
   source, tag and page, and 7-day weeks ending yesterday (UTC), the same
   blocks as the Google Analytics and sign-up numbers next to them. */
function summarize(rows, { now = new Date(), weeks = 8, since = null } = {}) {
  const hourMs = 60 * 60 * 1000;
  const dayMs = 24 * hourMs;
  const t = (r) => new Date(r.hour).getTime();
  const nowMs = now.getTime();
  const add = (o, k, n) => { if (k && n) o[k] = (o[k] || 0) + n; };

  const ai = (r) => (AI_NAMES.has(r.source) ? r.entries : 0);
  const last24 = { visits: 0, views: 0, aiVisits: 0, bySource: {}, byCampaign: {}, byPage: {}, byDevice: {} };
  const hourly = new Map();
  for (const r of rows) {
    const at = t(r);
    if (at >= nowMs - 48 * hourMs) {
      const h = hourly.get(at) || { hour: new Date(at).toISOString(), visits: 0, views: 0 };
      h.visits += r.entries; h.views += r.views;
      hourly.set(at, h);
    }
    if (at >= nowMs - 24 * hourMs) {
      last24.visits += r.entries; last24.views += r.views; last24.aiVisits += ai(r);
      add(last24.bySource, r.source, r.entries);
      add(last24.byCampaign, r.campaign, r.entries);
      add(last24.byPage, pageWords(r.path), r.entries);
      add(last24.byDevice, r.device, r.entries);
    }
  }

  const end = new Date(now);
  end.setUTCHours(0, 0, 0, 0); // midnight today = the end of yesterday
  const blocks = [];
  for (let w = weeks - 1; w >= 0; w--) {
    const to = end.getTime() - 7 * w * dayMs;
    const from = to - 7 * dayMs;
    blocks.push({ start: from, stop: to, from: new Date(from).toISOString().slice(0, 10),
                  to: new Date(to - dayMs).toISOString().slice(0, 10), visits: 0, views: 0, aiVisits: 0, bySource: {}, byPage: {} });
  }
  for (const r of rows) {
    const at = t(r);
    const b = blocks.find((x) => at >= x.start && at < x.stop);
    if (!b) continue;
    b.visits += r.entries; b.views += r.views; b.aiVisits += ai(r);
    add(b.bySource, r.source, r.entries);
    add(b.byPage, pageWords(r.path), r.entries);
  }
  const latest = blocks[blocks.length - 1];
  const prev = blocks.length > 1 ? blocks[blocks.length - 2] : null;
  return {
    since: since ? new Date(since).toISOString() : null,
    from: latest.from,
    to: latest.to,
    visits: latest.visits,
    views: latest.views,
    aiVisits: latest.aiVisits,
    previous: prev ? prev.visits : null,
    bySource: latest.bySource,
    byPage: latest.byPage,
    last24h: last24,
    hourly: [...hourly.values()].sort((a, b) => a.hour.localeCompare(b.hour)),
    history: blocks.map((b) => ({ from: b.from, to: b.to, visits: b.visits, views: b.views, aiVisits: b.aiVisits })),
  };
}

module.exports = { parseVisit, makeLimiter, clientIp, summarize, pageWords, cleanPath, deviceOf, SITE_HOSTS };
