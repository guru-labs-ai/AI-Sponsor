// Posts into #ai-sponsor: the app's key first (deletable), the webhook as fallback. Run: node test-support-slack.js
const assert = require('assert');
const { postToSupportChannel, DEFAULT_CHANNEL } = require('./support-slack');
let pass = 0, fail = 0;
async function t(name, fn) { try { await fn(); pass++; console.log('PASS', name); } catch (e) { fail++; console.log('FAIL', name, '-', e.message); } }
const quiet = { error() {} };
function fakeFetch(slackReply) {
  const calls = [];
  const f = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body), auth: opts.headers.Authorization });
    if (url.includes('chat.postMessage')) { if (slackReply instanceof Error) throw slackReply; return { json: async () => slackReply }; }
    return { ok: true }; };
  f.calls = calls; return f;
}
(async () => {
  await t('with the app key: posts with chat.postMessage to #ai-sponsor, no webhook', async () => {
    const f = fakeFetch({ ok: true, ts: '1.2' });
    const r = await postToSupportChannel('hello', { env: { SLACK_SUPPORT_BOT_TOKEN: 'xoxb-1', SLACK_SUPPORT_WEBHOOK: 'https://hook' }, fetchImpl: f, log: quiet });
    assert.deepStrictEqual(r, { via: 'bot', ts: '1.2' });
    assert.strictEqual(f.calls.length, 1);
    assert.strictEqual(f.calls[0].body.channel, DEFAULT_CHANNEL);
    assert.strictEqual(f.calls[0].body.text, 'hello');
    assert.strictEqual(f.calls[0].auth, 'Bearer xoxb-1');
    assert.strictEqual(f.calls[0].body.unfurl_links, false);
  });
  await t('SLACK_SUPPORT_CHANNEL overrides the channel', async () => {
    const f = fakeFetch({ ok: true, ts: '1' });
    await postToSupportChannel('x', { env: { SLACK_SUPPORT_BOT_TOKEN: 'k', SLACK_SUPPORT_CHANNEL: 'C123' }, fetchImpl: f, log: quiet });
    assert.strictEqual(f.calls[0].body.channel, 'C123');
  });
  await t('Slack refuses the key: falls back to the webhook, same text', async () => {
    const f = fakeFetch({ ok: false, error: 'not_in_channel' });
    const r = await postToSupportChannel('hi', { env: { SLACK_SUPPORT_BOT_TOKEN: 'k', SLACK_SUPPORT_WEBHOOK: 'https://hook' }, fetchImpl: f, log: quiet });
    assert.strictEqual(r.via, 'webhook');
    assert.strictEqual(f.calls[1].url, 'https://hook');
    assert.deepStrictEqual(f.calls[1].body, { text: 'hi' });
  });
  await t('network error with the key: falls back to the webhook', async () => {
    const f = fakeFetch(new Error('ECONNRESET'));
    const r = await postToSupportChannel('hi', { env: { SLACK_SUPPORT_BOT_TOKEN: 'k', SLACK_SUPPORT_WEBHOOK: 'https://hook' }, fetchImpl: f, log: quiet });
    assert.strictEqual(r.via, 'webhook');
  });
  await t('no key: webhook only (how it worked before)', async () => {
    const f = fakeFetch({ ok: true });
    const r = await postToSupportChannel('hi', { env: { SLACK_SUPPORT_WEBHOOK: 'https://hook' }, fetchImpl: f, log: quiet });
    assert.strictEqual(r.via, 'webhook'); assert.strictEqual(f.calls.length, 1);
  });
  await t('neither set: does nothing', async () => {
    const f = fakeFetch({ ok: true });
    const r = await postToSupportChannel('hi', { env: {}, fetchImpl: f, log: quiet });
    assert.strictEqual(r.via, 'none'); assert.strictEqual(f.calls.length, 0);
  });
  await t('server.js sends both support posts through support-slack.js, never the webhook directly', async () => {
    const src = require('fs').readFileSync(require.resolve('./server.js'), 'utf8');
    assert.strictEqual((src.match(/supportSlack\.postToSupportChannel\(text\)/g) || []).length, 2);
    assert.ok(!src.includes('process.env.SLACK_SUPPORT_WEBHOOK'), 'server.js should not read the webhook itself any more');
  });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
