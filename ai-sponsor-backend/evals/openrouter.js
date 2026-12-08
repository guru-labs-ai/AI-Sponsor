/* Puts any model behind the sponsor for the evals, through OpenRouter.

   D3 in Mariam's Recovery LLM plan (1 Dec 2026): small models against
   today's sponsor on the same test conversations, graded by the same judge.
   run-eval.js uses this only when it is given --model or --estimate;
   without them nothing here is loaded and the evals run exactly as before.

   attach(client, router) swaps the server's Anthropic client for one that
   sends each call to OpenRouter's chat completions API and hands back an
   answer shaped like Anthropic's. getSponsorReply runs unchanged: the same
   instructions, the same history, the same rewrite steps. Only the model
   answering differs.

   Refused on purpose, loudly, instead of quietly doing something the live
   sponsor does not do: tool calls (the reply path sends none; follow-up
   research does) and streaming (voice only), and any content block that is
   not text.

   The key comes from OPENROUTER_API_KEY and never appears in any output. */

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

/* Dollars per million tokens, read on each model's OpenRouter page on
   4 Dec 2026 (Granite on 8 Dec 2026). A model that is not listed still runs; its cost shows as
   unknown unless --price-in and --price-out are given, or OpenRouter
   reports the cost of the call itself. */
const PRICES = {
  'qwen/qwen3.5-9b': { input: 0.07644, output: 0.11172 },
  'mistralai/ministral-8b-2512': { input: 0.15, output: 0.15 },
  'mistralai/ministral-3b-2512': { input: 0.1, output: 0.1 },
  'ibm-granite/granite-4.2-8b': { input: 0.06, output: 0.15 },
};

/* Text of an Anthropic content value: a string, or a list of blocks. */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (!Array.isArray(content)) throw new Error('message content must be text or a list of text blocks');
  return content.map((b) => {
    if (b && b.type === 'text') return b.text || '';
    throw new Error(`content block "${b && b.type}" is not supported by the OpenRouter runner`);
  }).join('');
}

/* Anthropic's system + messages as one chat completions message list.
   System blocks are joined with a blank line; cache markers are dropped,
   because they only mean something to Anthropic. */
function toChatMessages({ system, messages } = {}) {
  const out = [];
  const sys = Array.isArray(system) ? system.map((b) => textOf([b])).join('\n\n') : textOf(system);
  if (sys.trim()) out.push({ role: 'system', content: sys });
  for (const msg of messages || []) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) {
      throw new Error(`message role "${msg && msg.role}" is not supported by the OpenRouter runner`);
    }
    out.push({ role: msg.role, content: textOf(msg.content) });
  }
  return out;
}

/* Some small models think out loud between <think> tags. Members never see
   that, so neither does the judge. An answer that is only an unfinished
   thought comes out empty, which the judge then fails, as it should. */
function withoutThinking(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^\s*<think>[\s\S]*$/i, '')
    .trim();
}

const STOP_REASONS = { stop: 'end_turn', length: 'max_tokens', content_filter: 'refusal', tool_calls: 'tool_use' };

/* An OpenRouter answer, shaped like an Anthropic message. */
function toAnthropicMessage(json, model) {
  const choice = (json && Array.isArray(json.choices) && json.choices[0]) || {};
  const message = choice.message || {};
  const raw = typeof message.content === 'string' ? message.content : textOf(message.content || []);
  const usage = (json && json.usage) || {};
  return {
    id: (json && json.id) || null,
    type: 'message',
    role: 'assistant',
    model: (json && json.model) || model,
    content: [{ type: 'text', text: withoutThinking(raw) }],
    stop_reason: STOP_REASONS[choice.finish_reason] || 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens || 0,
      output_tokens: usage.completion_tokens || 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  };
}

/* Checks that apply to every call, real or estimated. */
function bodyOf(params) {
  // _kind and _who are spend.js's labels, never part of a request.
  const { _kind, _who, ...body } = params || {};
  if (Array.isArray(body.tools) && body.tools.length) throw new Error('tool calls are not supported by the OpenRouter runner');
  if (body.stream) throw new Error('streaming is not supported by the OpenRouter runner');
  return body;
}

const elapsedMs = (started) => Number(process.hrtime.bigint() - started) / 1e6;

/* The client that really calls OpenRouter. It keeps its own tally, since
   these calls are not on the Anthropic account and spend.js never sees them. */
function createRouter({
  model,
  apiKey,
  fetchImpl = globalThis.fetch,
  prices = PRICES,
  price = null,
  reasoning = '',
  retries = 2,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!model) throw new Error('a model is required, e.g. --model qwen/qwen3.5-9b');
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is required for --model');
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available in this Node version');
  const rate = price || prices[model] || null;
  /* Some small models think before they answer, and the thinking counts
     against max_tokens. 'off' asks OpenRouter to skip it; low, medium or high
     sets how much. Left empty, each model does what it does by default. */
  if (reasoning && !['off', 'low', 'medium', 'high'].includes(reasoning)) throw new Error('reasoning must be off, low, medium or high');
  const tally = { model, reasoning: reasoning || 'default', calls: 0, input: 0, output: 0, cost: 0, costKnown: Boolean(rate), reportedCost: 0, reportedCalls: 0, empty: 0, ms: 0 };

  async function create(params) {
    const body = bodyOf(params);
    const request = { model, messages: toChatMessages(body), usage: { include: true } };
    if (body.max_tokens) request.max_tokens = body.max_tokens;
    if (typeof body.temperature === 'number') request.temperature = body.temperature;
    if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) request.stop = body.stop_sequences;
    if (reasoning === 'off') request.reasoning = { enabled: false };
    else if (reasoning) request.reasoning = { effort: reasoning };

    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await wait(1000 * attempt);
      const started = process.hrtime.bigint();
      let res;
      try {
        res = await fetchImpl(ENDPOINT, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
            'x-title': 'AI Sponsor evals',
          },
          body: JSON.stringify(request),
        });
      } catch (e) {
        lastError = new Error(`OpenRouter unreachable: ${e.message}`);
        continue;
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok || (json && json.error)) {
        const detail = (json && json.error && json.error.message) || `HTTP ${res.status}`;
        lastError = new Error(`OpenRouter ${res.status}: ${detail}`);
        if (res.status === 429 || res.status >= 500) continue;
        throw lastError;
      }
      const out = toAnthropicMessage(json, model);
      tally.calls += 1;
      tally.input += out.usage.input_tokens;
      tally.output += out.usage.output_tokens;
      tally.ms += elapsedMs(started);
      if (!out.content[0].text) tally.empty += 1;
      if (rate) tally.cost += (out.usage.input_tokens * rate.input + out.usage.output_tokens * rate.output) / 1e6;
      if (json.usage && typeof json.usage.cost === 'number') {
        tally.reportedCost += json.usage.cost;
        tally.reportedCalls += 1;
      }
      return out;
    }
    throw lastError || new Error('OpenRouter call failed');
  }

  return { create, tally };
}

/* For --estimate: answers every call with a short canned reply and records
   how big each request was. Makes no network call at all. */
function createCapture({ cannedReply = 'Thank you for telling me. I am here with you.' } = {}) {
  const calls = [];
  async function create(params) {
    const body = bodyOf(params);
    const messages = toChatMessages(body);
    calls.push({ chars: messages.reduce((n, msg) => n + msg.content.length, 0), maxTokens: body.max_tokens || 0 });
    return {
      id: 'estimate',
      type: 'message',
      role: 'assistant',
      model: 'estimate',
      content: [{ type: 'text', text: cannedReply }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    };
  }
  return { create, calls };
}

/* Points a client's messages.create (and beta.messages.create) at a router
   or a capture. Replaces spend.js's wrapper on purpose: these calls are not
   on the Anthropic account, so they must not be counted there. */
function attach(client, target) {
  const swap = (messages) => {
    if (messages && typeof messages.create === 'function') messages.create = (params) => target.create(params);
  };
  swap(client && client.messages);
  swap(client && client.beta && client.beta.messages);
  return client;
}

/* Rough tokens from characters, for estimates only. */
const tokensFromChars = (chars) => Math.ceil(chars / 4);

module.exports = {
  ENDPOINT, PRICES, textOf, toChatMessages, withoutThinking, toAnthropicMessage,
  createRouter, createCapture, attach, tokensFromChars,
};
