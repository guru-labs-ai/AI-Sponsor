/* The commands the daily blog task runs. See DAILY.md.
     node scripts/blog/blog.mjs facts AA
     node scripts/blog/blog.mjs check post.json AA
     node scripts/blog/blog.mjs build post.json AA "style" "topic"  */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, problems } from './build.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const [cmd, a, b, style, topic] = process.argv.slice(2);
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
} else if (cmd === 'check' || cmd === 'build') {
  if (!plan.sources[b]) stop(`Unknown program "${b}". Use one of: ${Object.keys(plan.sources).join(', ')}`);
  const post = json(a);
  const wrong = problems(post, { root, sources: [...plan.sources[b], ...plan.sources.everyone] });
  if (wrong.length) stop(`Fix these:\n- ${wrong.join('\n- ')}`);
  if (cmd === 'check') console.log('OK');
  else {
    if (!plan.styles[style] || !topic) stop('build needs the style (as in plan.json) and the topic');
    const date = new Date().toISOString().slice(0, 10);
    const url = build(post, { root, date });
    const file = path.join(here, 'history.json');
    fs.writeFileSync(file, `${JSON.stringify([...json(file), { date, slug: post.slug, program: b, style, topic, keyword: post.keyword }], null, 1)}\n`);
    console.log(`Built ${url}`);
  }
} else stop('facts, check or build');
