/* The commands the daily blog task runs. See DAILY.md.
     node scripts/blog/blog.mjs facts AA
     node scripts/blog/blog.mjs check scripts/blog/posts/<slug>.json
   and the one only GitHub runs (.github/workflows/blog-publish.yml):
     node scripts/blog/blog.mjs publish <file>  */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, linksOf, problems } from './build.mjs';
import { verify } from './verify.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const [cmd, a] = process.argv.slice(2);
const plan = json(path.join(here, 'plan.json'));
const stop = (m) => { console.error(m); process.exit(1); };

if (cmd === 'facts') {
  const d = json(path.join(root, 'ai-sponsor-backend/meetings-data.json'));
  const m = d.meetings.filter((x) => x.program === a);
  if (!m.length) console.log(`We hold no meeting list for ${a}.`);
  else {
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    console.log(`Our list from ${a}'s official directory, updated ${d.generatedAt.slice(0, 10)}: ${m.reduce((n, x) => n + x.days.length, 0)} weekly online meetings in English (${days.map((n, i) => `${n} ${m.filter((x) => x.days.includes(i)).length}`).join(', ')}, by each meeting's own local day). Only meetings with a public link, so never call it all of them.`);
  }
} else if (cmd === 'check' || cmd === 'publish') {
  const entry = json(a);
  const { program, style, topic, post } = entry;
  if (!plan.sources[program] || program === 'everyone') stop(`Unknown program "${program}"`);
  if (!plan.styles[style] || !topic || !post) stop('program, style (as in plan.json), topic and post are all needed');
  const file = path.join(here, 'history.json');
  const history = json(file);
  const date = new Date().toISOString().slice(0, 10);
  const sources = [...plan.sources[program], ...plan.sources.everyone];
  const wrong = [
    ...(history.some((h) => h.date === date) ? ['a post already went out today'] : []),
    ...(history.at(-1)?.style === style ? [`the last post was a "${style}" too, use another style`] : []),
    ...problems(post, { root, sources }),
    ...await verify(entry, { sources, links: linksOf(post) }),
  ];
  if (wrong.length) stop(`Fix these:\n- ${wrong.join('\n- ')}`);
  if (cmd === 'check') console.log('OK');
  else {
    const url = build(post, { root, date });
    fs.writeFileSync(file, `${JSON.stringify([...history, { date, slug: post.slug, program, style, topic, keyword: post.keyword }], null, 1)}\n`);
    fs.writeFileSync(path.join(here, 'posts', `${post.slug}.json`), `${JSON.stringify(entry, null, 1)}\n`);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `slug=${post.slug}\n`);
    console.log(url);
  }
} else stop('facts, check or publish');
