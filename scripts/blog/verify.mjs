/* Checks the facts behind a post against the official pages themselves.
   Every fact comes with the page and a few words exactly as they stand there.
   If a page opens and the words are not on it, the fact does not count. */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', ndash: '-', mdash: '-', hellip: '...' };
export const flat = (s) => String(s)
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&([a-z]+);/gi, (m, n) => named[n.toLowerCase()] ?? ' ')
  .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

async function open(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html' }, signal: AbortSignal.timeout(20000) });
    return { status: r.status, text: r.ok ? flat(await r.text()) : '' };
  } catch { return { status: 0, text: '' }; }
}

export async function verify(entry, { sources, links }) {
  const out = [];
  const okHost = (u) => { try { const h = new URL(u).hostname; return u.startsWith('https://') && sources.some((s) => h === s || h.endsWith(`.${s}`)); } catch { return false; } };
  const facts = Array.isArray(entry.facts) ? entry.facts : [];
  if (facts.length < 4) out.push(`only ${facts.length} facts with a source, needs at least 4`);
  for (const f of facts) {
    if (!okHost(f.url)) out.push(`fact source ${f.url} is not an official site`);
    const n = flat(f.quote || '').split(' ').filter(Boolean).length;
    if (n < 4 || n > 15) out.push(`the words for "${f.claim}" must be 4 to 15 words copied from the page`);
  }
  if (out.length) return out;
  const urls = [...new Set([...facts.map((f) => f.url), ...links.filter((l) => l.startsWith('https://'))])];
  const pages = Object.fromEntries(await Promise.all(urls.map(async (u) => [u, await open(u)])));
  for (const l of links) if ([404, 410].includes(pages[l]?.status)) out.push(`${l} is a dead link (${pages[l].status})`);
  const missing = facts.filter((f) => pages[f.url].text.length > 500 && !pages[f.url].text.includes(flat(f.quote)));
  const found = facts.filter((f) => pages[f.url].text.includes(flat(f.quote))).length;
  if (missing.length) out.push(...missing.map((f) => `not on ${f.url}: "${f.quote}" (for: ${f.claim})`));
  if (found < 2) out.push(`only ${found} facts could be confirmed on the official pages, needs at least 2`);
  return out;
}
