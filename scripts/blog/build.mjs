/* Turns a drafted post into the site's own page, and lists it in the blog
   index, sitemap.xml and llms.txt. No AI here. The writer never sends HTML:
   only plain text with [links](url), so nothing it writes can break a page. */
import fs from 'node:fs';
import path from 'node:path';

const SITE = 'https://getaisponsor.com';
const read = (root, f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const write = (root, f, s) => fs.writeFileSync(path.join(root, f), s);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const LINK = /\[([^\]]+)\]\(((?:https:\/\/|\/)[^\s)]+)\)/g;
const rich = (s) => esc(s).replace(LINK, '<a href="$2">$1</a>');
const plain = (s) => String(s).replace(LINK, '$1');
const block = (b) => (b.type === 'list'
  ? `    <ul>\n${b.items.map((i) => `      <li>${rich(i)}</li>`).join('\n')}\n    </ul>`
  : `    <p>${rich(b.text)}</p>`);

export const wordsOf = (p) => [p.answer, ...p.intro, ...p.sections.flatMap((s) => [s.heading,
  ...s.blocks.flatMap((b) => (b.type === 'list' ? b.items : [b.text]))])].map(plain).join(' ');
export const linksOf = (p) => [...JSON.stringify(p).matchAll(LINK)].map((m) => m[2]);
export const slugs = (root) => fs.readdirSync(path.join(root, 'blog'), { withFileTypes: true })
  .filter((d) => d.isDirectory()).map((d) => d.name);

/* The rules a draft has to pass. Returns what is wrong, in words the writer
   can act on. An empty list means it may be published. */
export function problems(p, { root, sources }) {
  const out = [];
  const body = wordsOf(p);
  const all = JSON.stringify(p);
  const count = body.split(/\s+/).length;
  const low = (s) => s.toLowerCase();
  const kw = low(p.keyword);
  const has = (s) => kw.split(/\s+/).filter((w) => w.length > 2).every((w) => low(s).includes(w));
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(p.slug) || p.slug.length > 60) out.push('slug: lowercase words with dashes, 60 characters at most');
  if (slugs(root).includes(p.slug)) out.push(`slug "${p.slug}" already exists, pick another angle`);
  if (p.title.length > 65) out.push(`title is ${p.title.length} characters, 65 at most`);
  if (p.meta.length < 110 || p.meta.length > 155) out.push(`meta is ${p.meta.length} characters, needs 110 to 155`);
  if (!has(p.title)) out.push(`the main search "${p.keyword}" is not in the title`);
  if (!has(`${p.answer} ${p.intro.join(' ')}`)) out.push(`the main search "${p.keyword}" is not in the short answer or opening`);
  const answer = plain(p.answer).split(/\s+/).length;
  if (answer < 35 || answer > 75) out.push(`the short answer is ${answer} words, needs 35 to 75`);
  if (count < 550 || count > 1250) out.push(`the post is ${count} words, needs 550 to 1250`);
  const repeats = low(body).split(kw).length - 1;
  if (repeats > Math.max(4, count / 110)) out.push(`"${p.keyword}" is repeated ${repeats} times, that reads as stuffing`);
  if (p.faq.length < 3 || p.faq.length > 5) out.push('needs 3 to 5 FAQ questions');
  if (/[—–]/.test(all)) out.push('no long dashes, use commas or full stops');
  const slop = all.match(/\b(delve|tapestry|navigat(?:e|ing) the|in today's|game.?changer|unlock|journey|embark|testament|crucial|vital role|it's important to note|worth noting|here is what|whether you're)\b/i);
  if (slop) out.push(`"${slop[0]}" sounds like AI, say it plainly`);
  const british = all.match(/\b(programme|recognise|organis\w+|behaviour|colour|centre|realise|counsell\w+)\b/i);
  if (british) out.push(`American spelling: "${british[0]}"`);
  if (/\b(cures?|guarantee[ds]?|clinically proven)\b/i.test(all)) out.push('no medical promises');
  if (/\b(dosage|\d+ ?mg|stop taking|quit cold turkey|detox at home|instead of (?:a doctor|therapy|treatment|medication))\b/i.test(all)) out.push('no medical advice');
  if (/\b(?:endorsed|approved|recommended|certified) by (?:AA|NA|OA|DA|UA|ACA|SLAA|Al-Anon|Alcoholics|Narcotics|Overeaters|Debtors)/i.test(all)) out.push('never say a fellowship endorses anything');
  const money = [...all.matchAll(/AI Sponsor[^.]{0,80}?\$(\d+(?:\.\d+)?)/g)].map((m) => m[1]).filter((n) => !['5', '49'].includes(n));
  if (money.length) out.push(`AI Sponsor costs $5 a month or $49 a year, not $${money[0]}`);
  const phones = (all.match(/\+?\d[\d\s().-]{8,}\d/g) || []).filter((n) => !/^\+?1?8006624357$/.test(n.replace(/\D/g, '')) && n.replace(/\D/g, '').length >= 10);
  if (phones.length) out.push(`leave out the phone number ${phones[0]}, link to the official page instead`);
  const links = linksOf(p);
  const inside = links.filter((l) => l.startsWith('/'));
  for (const l of inside) if (!fs.existsSync(path.join(root, l.split(/[#?]/)[0], 'index.html'))) out.push(`${l} is not a page on our site`);
  if (new Set(inside.filter((l) => l.startsWith('/blog/'))).size < 2) out.push('link to at least 2 of our other posts');
  const outside = links.filter((l) => !l.startsWith('/'));
  const okHost = (h) => sources.some((s) => h === s || h.endsWith(`.${s}`));
  for (const l of outside) if (!okHost(new URL(l).hostname)) out.push(`${l} is not on an official site we allow`);
  if (!outside.length) out.push('link to the official page the facts came from');
  return out;
}

export function build(p, { root, date }) {
  const long = new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const url = `${SITE}/blog/${p.slug}/`;
  const org = { '@type': 'Organization', '@id': `${SITE}/#org`, name: 'AI Sponsor', url: `${SITE}/` };
  const crumb = (position, name, item) => ({ '@type': 'ListItem', position, name, item });
  const schema = { '@context': 'https://schema.org', '@graph': [
    { '@type': 'BlogPosting', '@id': `${url}#post`, headline: p.title, description: p.meta, url,
      datePublished: date, dateModified: date, inLanguage: 'en', author: org, publisher: { ...org, logo: `${SITE}/logo.png` },
      isPartOf: { '@id': `${SITE}/blog/#blog`, name: 'AI Sponsor Blog', url: `${SITE}/blog/` },
      mainEntityOfPage: url, image: `${SITE}/logo.png`, keywords: [p.keyword, ...p.related_searches].join(', '),
      citation: [...new Set(linksOf(p).filter((l) => !l.startsWith('/')))].map((u) => ({ '@type': 'CreativeWork', name: new URL(u).hostname, url: u })) },
    { '@type': 'FAQPage', mainEntity: p.faq.map((f) => ({ '@type': 'Question', name: f.question, acceptedAnswer: { '@type': 'Answer', text: plain(f.answer) } })) },
    { '@type': 'BreadcrumbList', itemListElement: [crumb(1, 'AI Sponsor', `${SITE}/`), crumb(2, 'Blog', `${SITE}/blog/`), crumb(3, p.title, url)] },
  ] };
  const body = [
    ...p.intro.map((t) => `    <p>${rich(t)}</p>`),
    ...p.sections.flatMap((s) => [`    <h2>${esc(s.heading)}</h2>`, ...s.blocks.map(block)]),
    '    <h2>Common questions</h2>',
    ...p.faq.flatMap((f) => [`    <h3>${esc(f.question)}</h3>`, `    <p>${rich(f.answer)}</p>`]),
  ].join('\n\n');
  let index = read(root, 'blog/index.html');
  const fill = {
    VERSION: (index.match(/\?v=([0-9a-f]+)/) || [])[1] || date, TITLE_TAG: `${esc(p.title)} | AI Sponsor`,
    META: esc(p.meta), H1: esc(p.title), SHORT: esc(p.title), DATE: date, DATE_LONG: long, SLUG: p.slug,
    MINUTES: Math.max(2, Math.round(wordsOf(p).split(/\s+/).length / 230)), ANSWER: rich(p.answer), BODY: body,
    CTA: esc(p.cta), SCHEMA: JSON.stringify(schema, null, 2).replace(/</g, '\\u003c'),
  };
  const page = read(root, 'scripts/blog/template.txt').replace(/{{(\w+)}}/g, (m, k) => {
    if (!(k in fill)) throw new Error(`template asks for ${k}`);
    return String(fill[k]);
  });
  fs.mkdirSync(path.join(root, 'blog', p.slug), { recursive: true });
  write(root, `blog/${p.slug}/index.html`, page);

  const put = (s, before, add, where) => {
    if (s.split(before).length < 2) throw new Error(`could not find where to add the post in ${where}`);
    return s.replace(before, () => add);
  };
  const card = `    <a class="post-card" href="/blog/${p.slug}/">\n      <div class="post-meta">${long}</div>\n      <h2>${esc(p.title)}</h2>\n      <p>${esc(p.meta)}</p>\n      <span class="more">Read it &rarr;</span>\n    </a>\n`;
  index = put(index, '<div class="post-list">\n', `<div class="post-list">\n\n${card}`, 'blog/index.html');
  const item = JSON.stringify({ '@type': 'BlogPosting', headline: p.title, url, datePublished: date, dateModified: date }, null, 2)
    .replace(/</g, '\\u003c').split('\n').map((l) => `        ${l}`).join('\n');
  index = put(index, '"blogPost": [\n', `"blogPost": [\n${item},\n`, 'blog/index.html');
  write(root, 'blog/index.html', index);

  let map = read(root, 'sitemap.xml').replace(/(<loc>https:\/\/getaisponsor\.com\/blog\/<\/loc>\s*<lastmod>)[^<]*/, `$1${date}`);
  map = put(map, '</urlset>', `  <url>\n    <loc>${url}</loc>\n    <lastmod>${date}</lastmod>\n    <changefreq>monthly</changefreq>\n    <priority>0.8</priority>\n  </url>\n</urlset>`, 'sitemap.xml');
  write(root, 'sitemap.xml', map);

  const lines = read(root, 'llms.txt').split('\n');
  const last = lines.reduce((n, l, i) => (l.startsWith('- ') && /getaisponsor\.com\/blog\/[a-z0-9-]+\//.test(l) ? i : n), -1);
  if (last < 0) throw new Error('could not find the blog list in llms.txt');
  lines.splice(last + 1, 0, `- ${p.title}: ${url} (${plain(p.answer)})`);
  write(root, 'llms.txt', lines.join('\n'));
  return url;
}
