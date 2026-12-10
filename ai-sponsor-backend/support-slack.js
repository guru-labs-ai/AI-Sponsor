/* Posts into #ai-sponsor (support tickets, deletion requests, deletion outcomes).

   Since 10 Dec 2026 through the AI Sponsor Support app's own key (SLACK_SUPPORT_BOT_TOKEN),
   so a post can be corrected or deleted afterwards. Posts sent through the app's webhook can
   never be deleted, except by a workspace admin: Mariam hit that on 10 Dec with three
   duplicate Kiki tickets. The bot was added to #ai-sponsor the same day.

   If the key is not set, or Slack refuses it, the post goes through the old webhook
   (SLACK_SUPPORT_WEBHOOK) so nothing is lost. If neither is set it quietly does nothing. */
const DEFAULT_CHANNEL = 'C0B2BEYJBAN'; // #ai-sponsor

async function postToSupportChannel(text, { env = process.env, fetchImpl = fetch, log = console } = {}) {
  const token = env.SLACK_SUPPORT_BOT_TOKEN;
  if (token) {
    try {
      const r = await fetchImpl('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ channel: env.SLACK_SUPPORT_CHANNEL || DEFAULT_CHANNEL, text, unfurl_links: false, unfurl_media: false }),
      });
      const j = await r.json();
      if (j.ok) return { via: 'bot', ts: j.ts };
      log.error('[support] Slack refused the app key:', j.error, '- sending through the webhook instead');
    } catch (e) {
      log.error('[support] posting with the app key failed:', e.message, '- sending through the webhook instead');
    }
  }
  const url = env.SLACK_SUPPORT_WEBHOOK;
  if (!url) return { via: 'none' };
  await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  return { via: 'webhook' };
}

module.exports = { postToSupportChannel, DEFAULT_CHANNEL };
