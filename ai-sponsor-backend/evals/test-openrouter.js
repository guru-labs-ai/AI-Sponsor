/* Offline tests for evals/openrouter.js, the any-model switch for the evals
   (D3). No network, no API key, no spend: every call goes to a fake fetch.
   Run: node evals/test-openrouter.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const or = require('./openrouter');

let passed = 0;
const tests = [];
const check = (name, fn) => tests.push([name, fn]);
const section = (title) => tests.push([title, null]);

/* A fetch that answers from a list and remembers what it was sent. */
function fakeFetch(answers) {
  const sent = [];
  const fn = async (url, init) => {
    sent.push({ url, init, body: JSON.parse(init.body) });
    const a = answers.shift();
    if (a instanceof Error) throw a;
    return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => a.json };
  };
  fn.sent = sent;
  return fn;
}
const okAnswer = (text, extra = {}) => ({
  status: 200,
  json: { id: 'gen-1', model: 'qwen/qwen3.5-9b', choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 100, ...extra } },
});
const noWait = async () => {};

section('openrouter: turning Anthropic requests into chat messages');
check('system blocks are joined, cache markers dropped, history kept in order', () => {
  const out = or.toChatMessages({
    system: [{ type: 'text', text: 'You are a sponsor.', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'Today is Tuesday.' }],
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'Hey, ' }, { type: 'text', text: 'good to hear from you.' }] },
      { role: 'user', content: [{ type: 'text', text: 'rough day', cache_control: { type: 'ephemeral' } }] },
    ],
  });
  assert.deepStrictEqual(out, [
    { role: 'system', content: 'You are a sponsor.\n\nToday is Tuesday.' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'Hey, good to hear from you.' },
    { role: 'user', content: 'rough day' },
  ]);
});
check('a plain string system prompt works, and an empty one adds no system message', () => {
  assert.deepStrictEqual(or.toChatMessages({ system: 'Rules.', messages: [] }), [{ role: 'system', content: 'Rules.' }]);
  assert.deepStrictEqual(or.toChatMessages({ messages: [{ role: 'user', content: 'x' }] }), [{ role: 'user', content: 'x' }]);
});
check('an image or tool block is refused, not silently dropped', () => {
  assert.throws(() => or.toChatMessages({ messages: [{ role: 'user', content: [{ type: 'image', source: {} }] }] }), /not supported/);
  assert.throws(() => or.toChatMessages({ messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 't' }] }] }), /not supported/);
});
check('an unknown role is refused', () => {
  assert.throws(() => or.toChatMessages({ messages: [{ role: 'tool', content: 'x' }] }), /role "tool"/);
});

section('openrouter: turning answers back into Anthropic messages');
check('text, stop reason and token counts come back in Anthropic shape', () => {
  const m = or.toAnthropicMessage(okAnswer('Glad you wrote.').json, 'qwen/qwen3.5-9b');
  assert.deepStrictEqual(m.content, [{ type: 'text', text: 'Glad you wrote.' }]);
  assert.strictEqual(m.stop_reason, 'end_turn');
  assert.strictEqual(m.usage.input_tokens, 1000);
  assert.strictEqual(m.usage.output_tokens, 100);
  assert.strictEqual(m.role, 'assistant');
});
check('a cut-off answer reads as max_tokens, like Anthropic says it', () => {
  const json = okAnswer('half').json; json.choices[0].finish_reason = 'length';
  assert.strictEqual(or.toAnthropicMessage(json, 'm').stop_reason, 'max_tokens');
});
check('thinking between <think> tags never reaches the reply', () => {
  assert.strictEqual(or.withoutThinking('<think>plan it</think>\nHere for you.'), 'Here for you.');
  assert.strictEqual(or.withoutThinking('<think>never finished'), '');
  assert.strictEqual(or.withoutThinking('No tags at all.'), 'No tags at all.');
});
check('answers given as a list of text parts are joined', () => {
  const json = okAnswer('').json; json.choices[0].message.content = [{ type: 'text', text: 'One ' }, { type: 'text', text: 'two.' }];
  assert.strictEqual(or.toAnthropicMessage(json, 'm').content[0].text, 'One two.');
});

section('openrouter: the router');
check('needs a model and a key', () => {
  assert.throws(() => or.createRouter({ apiKey: 'k', fetchImpl: () => {} }), /model is required/);
  assert.throws(() => or.createRouter({ model: 'qwen/qwen3.5-9b', fetchImpl: () => {} }), /OPENROUTER_API_KEY/);
});
check('sends the right request and never forwards spend.js labels', async () => {
  const fetchImpl = fakeFetch([okAnswer('Here.')]);
  const r = or.createRouter({ model: 'qwen/qwen3.5-9b', apiKey: 'test-key', fetchImpl, wait: noWait });
  await r.create({ _kind: 'reply', _who: 'wa-1', model: 'claude-opus-4-8', max_tokens: 1024, system: 'S', messages: [{ role: 'user', content: 'hi' }] });
  const { url, init, body } = fetchImpl.sent[0];
  assert.strictEqual(url, or.ENDPOINT);
  assert.strictEqual(init.method, 'POST');
  assert.strictEqual(init.headers.authorization, 'Bearer test-key');
  assert.strictEqual(body.model, 'qwen/qwen3.5-9b'); // the Claude model name is replaced
  assert.strictEqual(body.max_tokens, 1024);
  assert.deepStrictEqual(body.usage, { include: true });
  assert.deepStrictEqual(body.messages, [{ role: 'system', content: 'S' }, { role: 'user', content: 'hi' }]);
  assert.ok(!('_kind' in body) && !('_who' in body));
});
check('counts tokens and prices them from the table', async () => {
  const fetchImpl = fakeFetch([okAnswer('a'), okAnswer('b', { cost: 0.0002 })]);
  const r = or.createRouter({ model: 'qwen/qwen3.5-9b', apiKey: 'k', fetchImpl, wait: noWait });
  await r.create({ messages: [{ role: 'user', content: 'x' }] });
  await r.create({ messages: [{ role: 'user', content: 'y' }] });
  assert.strictEqual(r.tally.calls, 2);
  assert.strictEqual(r.tally.input, 2000);
  assert.strictEqual(r.tally.output, 200);
  const p = or.PRICES['qwen/qwen3.5-9b'];
  assert.ok(Math.abs(r.tally.cost - (2000 * p.input + 200 * p.output) / 1e6) < 1e-12);
  assert.strictEqual(r.tally.reportedCalls, 1);
  assert.ok(Math.abs(r.tally.reportedCost - 0.0002) < 1e-12);
});
check('a model with no price on file still runs, and says its cost is unknown', async () => {
  const r = or.createRouter({ model: 'someone/new-model', apiKey: 'k', fetchImpl: fakeFetch([okAnswer('ok')]), wait: noWait });
  await r.create({ messages: [{ role: 'user', content: 'x' }] });
  assert.strictEqual(r.tally.costKnown, false);
  assert.strictEqual(r.tally.cost, 0);
});
check('an explicit price wins over the table', async () => {
  const r = or.createRouter({ model: 'qwen/qwen3.5-9b', apiKey: 'k', price: { input: 1, output: 2 }, fetchImpl: fakeFetch([okAnswer('ok')]), wait: noWait });
  await r.create({ messages: [{ role: 'user', content: 'x' }] });
  assert.ok(Math.abs(r.tally.cost - (1000 * 1 + 100 * 2) / 1e6) < 1e-12);
});
check('a busy or failing service is retried, then works', async () => {
  const fetchImpl = fakeFetch([{ status: 429, json: { error: { message: 'slow down' } } }, new Error('socket hang up'), okAnswer('fine')]);
  const r = or.createRouter({ model: 'qwen/qwen3.5-9b', apiKey: 'k', fetchImpl, wait: noWait });
  const m = await r.create({ messages: [{ role: 'user', content: 'x' }] });
  assert.strictEqual(m.content[0].text, 'fine');
  assert.strictEqual(fetchImpl.sent.length, 3);
});
check('a refused request is not retried and the reason is kept', async () => {
  const fetchImpl = fakeFetch([{ status: 400, json: { error: { message: 'bad model id' } } }]);
  const r = or.createRouter({ model: 'nope/x', apiKey: 'k', fetchImpl, wait: noWait });
  await assert.rejects(() => r.create({ messages: [{ role: 'user', content: 'x' }] }), /OpenRouter 400: bad model id/);
  assert.strictEqual(fetchImpl.sent.length, 1);
});
check('an error inside a 200 answer is still an error', async () => {
  const r = or.createRouter({ model: 'qwen/qwen3.5-9b', apiKey: 'k', fetchImpl: fakeFetch([{ status: 200, json: { error: { message: 'provider down' } } }]), wait: noWait, retries: 0 });
  await assert.rejects(() => r.create({ messages: [{ role: 'user', content: 'x' }] }), /provider down/);
});
check('tool calls and streaming are refused before anything is sent', async () => {
  const fetchImpl = fakeFetch([]);
  const r = or.createRouter({ model: 'qwen/qwen3.5-9b', apiKey: 'k', fetchImpl, wait: noWait });
  await assert.rejects(() => r.create({ tools: [{ type: 'web_search_20250305' }], messages: [] }), /tool calls/);
  await assert.rejects(() => r.create({ stream: true, messages: [] }), /streaming/);
  assert.strictEqual(fetchImpl.sent.length, 0);
});
check('reasoning: off and effort levels are sent, a wrong value is refused', async () => {
  const fetchImpl = fakeFetch([okAnswer('a'), okAnswer('b'), okAnswer('c')]);
  const off = or.createRouter({ model: 'qwen/qwen3.5-9b', apiKey: 'k', fetchImpl, wait: noWait, reasoning: 'off' });
  await off.create({ messages: [] });
  const low = or.createRouter({ model: 'qwen/qwen3.5-9b', apiKey: 'k', fetchImpl, wait: noWait, reasoning: 'low' });
  await low.create({ messages: [] });
  const plain = or.createRouter({ model: 'qwen/qwen3.5-9b', apiKey: 'k', fetchImpl, wait: noWait });
  await plain.create({ messages: [] });
  assert.deepStrictEqual(fetchImpl.sent[0].body.reasoning, { enabled: false });
  assert.deepStrictEqual(fetchImpl.sent[1].body.reasoning, { effort: 'low' });
  assert.ok(!('reasoning' in fetchImpl.sent[2].body));
  assert.throws(() => or.createRouter({ model: 'm', apiKey: 'k', fetchImpl, reasoning: 'max' }), /reasoning must be/);
});
check('an empty answer is counted, so a run can say thinking ate the tokens', async () => {
  const r = or.createRouter({ model: 'qwen/qwen3.5-9b', apiKey: 'k', fetchImpl: fakeFetch([okAnswer('<think>still going')]), wait: noWait });
  await r.create({ messages: [] });
  assert.strictEqual(r.tally.empty, 1);
});
check('the key never shows up in an error message', async () => {
  const r = or.createRouter({ model: 'qwen/qwen3.5-9b', apiKey: 'secret-123', fetchImpl: fakeFetch([{ status: 401, json: { error: { message: 'invalid key' } } }]), wait: noWait });
  await assert.rejects(() => r.create({ messages: [] }), (e) => !/secret-123/.test(e.message));
});

section('openrouter: attach and estimate');
check('attach points messages.create and beta.messages.create at the router', async () => {
  const client = { messages: { create: () => 'anthropic' }, beta: { messages: { create: () => 'anthropic beta' } } };
  const target = { create: async (p) => `routed ${p.model}` };
  or.attach(client, target);
  assert.strictEqual(await client.messages.create({ model: 'a' }), 'routed a');
  assert.strictEqual(await client.beta.messages.create({ model: 'b' }), 'routed b');
});
check('the estimate capture answers locally and measures each request', async () => {
  const cap = or.createCapture();
  const m = await cap.create({ _who: 'wa-1', max_tokens: 800, system: 'abcd', messages: [{ role: 'user', content: 'efgh' }] });
  assert.strictEqual(m.content[0].type, 'text');
  assert.ok(m.content[0].text.length > 0);
  assert.deepStrictEqual(cap.calls, [{ chars: 8, maxTokens: 800 }]);
  assert.strictEqual(or.tokensFromChars(8), 2);
});
check('the estimate refuses tool calls too, so it never under-counts a path', async () => {
  const cap = or.createCapture();
  await assert.rejects(() => cap.create({ tools: [{}], messages: [] }), /tool calls/);
});
check('prices on file are positive numbers per million tokens', () => {
  for (const [id, p] of Object.entries(or.PRICES)) {
    assert.ok(p.input > 0 && p.output > 0 && p.input < 50 && p.output < 50, id);
  }
});

section('run-eval.js wiring (read, not run)');
check('the runner only loads this module for --model or --estimate, and keeps the judge on Claude', () => {
  const src = fs.readFileSync(path.join(__dirname, 'run-eval.js'), 'utf8');
  assert.match(src, /\(MODEL \|\| ESTIMATE\) \? require\('\.\/openrouter'\) : null/);
  assert.match(src, /module\.exports\.__eval = \{ getSponsorReply, conversations, userProfiles, server, client \}/);
  assert.match(src, /const judgeClient = new Anthropic\(\{ apiKey: KEY \}\);/);
  assert.match(src, /openrouter\.attach\(client, sponsorRouter\)/);
  assert.doesNotMatch(src, /attach\(judgeClient/);
});
check('an estimate never uses the real Anthropic key', () => {
  const src = fs.readFileSync(path.join(__dirname, 'run-eval.js'), 'utf8');
  assert.match(src, /const KEY = \(ESTIMATE \|\| DRY_RUN\) \? 'sk-ant-estimate-makes-no-calls' : process\.env\.ANTHROPIC_API_KEY;/);
});

(async () => {
  for (const [name, fn] of tests) {
    if (!fn) { console.log(name); continue; }
    try { await fn(); passed += 1; console.log('  ok  ' + name); }
    catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; }
  }
  console.log(`\n${passed}/${tests.filter(([, fn]) => fn).length} passed`);
})();
