/* ─── Who still has access ───────────────────────────────────────────────────
   Until now `access` was written and never read. A cancellation set somebody to
   Unpaid in our database and in GoHighLevel, and their sponsor carried on
   answering exactly as before, because nothing anywhere checked. Same for
   `beta_expires_at`: the six months Matt promised is recorded and enforced by
   nothing.

   ⛔ THE TRAP, AND WHY THIS RULE IS SHAPED THE WAY IT IS. "Unpaid" does not
   mean "did not pay". `whatsapp.js` stamps every brand new WhatsApp arrival
   Unpaid, because a phone number on its own tells us nothing about who they
   are. Run naively against the live database on 7 Sep 2026, a rule that blocks
   Unpaid would have cut off four people, three of them active that week and one
   of them mid-conversation that day, none of whom had ever cancelled anything.
   Nobody would have been blocked for actually lapsing, because nobody has.

   So this blocks only on positive evidence that access ENDED:

     · they had a subscription, it is over, no identity is on beta, and the
       time it covered has run out (stripe.getEndedPlan). Somebody who cancels
       on day 27 of the free 30 days keeps the other three.

   Beta never pauses here (29 Dec 2026). The six-month dates in
   beta_expires_at start passing on 2 Jan 2027 for people Matt promised free
   access to, and what happens to the 60-day group codes is not decided.

   Everything else passes, including every unknown. On a product somebody talks
   to at 3am, the cost of wrongly staying open is that one person gets something
   free. The cost of wrongly closing is that somebody in trouble reaches for the
   one thing that answers and finds it gone. Those are not comparable, so this
   fails open, always, including when the database itself is unreachable.

   Off unless ACCESS_ENFORCEMENT=on. The switch exists because this is the first
   thing in the product that can take something away from somebody, and it
   should be turnable off in one action without a deploy.

   ACCESS_ENFORCEMENT_ONLY is a comma-separated list of user ids. While it is
   set, only those people can be paused (Mariam, 29 Dec: "start on these 2
   people first"). Empty or missing means everyone the rule covers.

   A paused person in trouble is still answered: see needsSponsorNow.
──────────────────────────────────────────────────────────────────────────── */

const ON = String(process.env.ACCESS_ENFORCEMENT || '').toLowerCase() === 'on';
const ONLY = String(process.env.ACCESS_ENFORCEMENT_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);

/* Can the pause reach this person at all. Asked of every identity they hold,
   so listing the wa- id also covers the reg- one their settings link opens. */
function appliesTo(ids) {
  if (!ON) return false;
  if (!ONLY.length) return true;
  return [].concat(ids || []).some((id) => ONLY.includes(id));
}

/* One a day at most. Somebody who writes six times in an evening is not told
   six times that their access has ended, which would read as nagging somebody
   who is already having a hard night. */
const REMIND_EVERY_MS = 24 * 60 * 60 * 1000;

function bestAccess(rows) {
  const values = rows.map((r) => String((r && r.access) || '').trim()).filter(Boolean);
  if (values.includes('Beta')) return 'Beta';
  if (values.includes('Paid')) return 'Paid';
  if (values.includes('Unpaid')) return 'Unpaid';
  return '';
}

/* Returns { allowed, reason }. `allowed` is the only field callers should
   branch on, and it is true whenever we are not certain. */
async function accessState(userId, { db, now = new Date(), endedPlan = null } = {}) {
  if (!ON) return { allowed: true, reason: 'enforcement-off' };
  if (!db || !db.enabled || !userId) return { allowed: true, reason: 'no-db' };

  let rows = [];
  try {
    const ids = await db.findAllIdentities(userId);
    if (!appliesTo([userId, ...ids])) return { allowed: true, reason: 'not-on-the-list' };
    for (const id of ids) {
      const u = await db.getUser(id);
      if (u) rows.push(u);
    }
  } catch (err) {
    console.warn(`[access] could not read ${userId}, letting them through: ${err.message}`);
    return { allowed: true, reason: 'lookup-failed' };
  }
  if (!rows.length) return { allowed: true, reason: 'no-record' };

  const access = bestAccess(rows);

  if (access === 'Beta') return { allowed: true, reason: 'beta' };

  /* The distinction the whole rule turns on. Unpaid with a subscription on file
     is somebody whose subscription ended. Unpaid with none is somebody who
     arrived on WhatsApp and never registered, which is not a lapse. */
  if (access === 'Unpaid') {
    const held = [...new Set(rows.map((r) => r.stripe_subscription_id).filter(Boolean))];
    if (!held.length) return { allowed: true, reason: 'never-registered' };
    /* Stripe is what knows which plan it was and how long it still covers.
       When it cannot say, they are let through, like every other unknown. */
    const lookup = endedPlan || require('./stripe').getEndedPlan;
    const plans = await Promise.all(held.map((id) => lookup(id).catch(() => null)));
    if (plans.some((p) => !p)) return { allowed: true, reason: 'plan-unknown' };
    if (plans.some((p) => p.live)) return { allowed: true, reason: 'plan-live' };
    const last = plans.sort((a, b) => (b.accessUntil || 0) - (a.accessUntil || 0))[0];
    if (last.accessUntil && last.accessUntil * 1000 > now.getTime()) {
      return { allowed: true, reason: 'time-left', until: last.accessUntil };
    }
    return { allowed: false, reason: 'subscription-ended', plan: last };
  }

  return { allowed: true, reason: access ? 'paid' : 'unknown' };
}

/* Not silence. Somebody writing to their sponsor and getting nothing back is
   the worst version of this, and it is what a naive gate does. They get one
   short message that says the sponsor is paused rather than gone, that what
   they have said is still here, and how to come back. */
function pausedText({ first, plan, link, lang = 'en' }) {
  const t = PAUSED[lang];
  if (t) {
    const p = priceText(plan, lang);
    return [
      `${first ? `${first}, ` : ''}${t.opener}`,
      `${plan && plan.theyCanceled ? t.canceled : t.ended} ${t.kept}`,
      link ? `${t.again(p)}\n\n${link}` : t.person,
    ].join('\n\n').replace(/^./, (c) => c.toUpperCase());
  }
  const hi = first ? `${first}, ` : '';
  const price = priceText(plan);
  /* Only somebody who canceled is told they did: a plan can also end because
     a payment failed. No crisis line in here (Mariam, 29 Dec): in a message
     about money it reads as if we suspect something. needsSponsorNow still
     answers anybody in trouble. */
  const why = plan && plan.theyCanceled
    ? 'We noticed you canceled your subscription, so unfortunately your sponsor is paused.'
    : 'Your subscription has ended, so unfortunately your sponsor is paused.';
  return (
    `${hi}quick note about your account, not a message from your sponsor.\n\n` +
    `${why} Nothing is deleted, and everything you have talked about is still here.\n\n` +
    (link
      ? `To carry on${price ? ` with the plan you chose, ${price}` : ''}, start it again here:\n\n${link}`
      : 'Reply to this message and a person will help you start it again.')
  );
}

/* The same message in the other languages the settings page speaks. Everybody
   else reads the English. */
const PAUSED = {
  es: {
    opener: 'una nota rápida sobre tu cuenta, no es un mensaje de tu padrino.',
    canceled: 'Vimos que cancelaste tu suscripción, así que lamentablemente tu padrino está en pausa.',
    ended: 'Tu suscripción ha terminado, así que lamentablemente tu padrino está en pausa.',
    kept: 'No se ha borrado nada, y todo lo que habéis hablado sigue aquí.',
    again: (p) => `Para seguir${p ? ` con el plan que elegiste, ${p}` : ''}, actívalo de nuevo aquí:`,
    person: 'Responde a este mensaje y una persona te ayudará a activarlo de nuevo.',
    per: { month: 'al mes', year: 'al año' },
    web: 'Tu suscripción ha terminado, así que tu padrino está en pausa. No se ha borrado nada. Escribe a tu padrino por WhatsApp y recibirás el enlace para volver a activar tu plan.',
  },
  fr: {
    opener: "petit message au sujet de votre compte, ce n'est pas votre parrain qui vous écrit.",
    canceled: 'Nous avons vu que vous avez résilié votre abonnement, votre parrain est donc malheureusement en pause.',
    ended: 'Votre abonnement a pris fin, votre parrain est donc malheureusement en pause.',
    kept: "Rien n'est supprimé, et tout ce dont vous avez parlé est toujours là.",
    again: (p) => `Pour continuer${p ? ` avec la formule que vous avez choisie, ${p}` : ''}, reprenez-la ici :`,
    person: "Répondez à ce message et une personne vous aidera à la reprendre.",
    per: { month: 'par mois', year: 'par an' },
    web: "Votre abonnement a pris fin, votre parrain est donc en pause. Rien n'est supprimé. Écrivez à votre parrain sur WhatsApp et vous recevrez le lien pour reprendre votre formule.",
  },
  de: {
    opener: 'kurze Info zu deinem Konto, keine Nachricht von deinem Sponsor.',
    canceled: 'Wir haben gesehen, dass du dein Abo gekündigt hast, deshalb pausiert dein Sponsor jetzt leider.',
    ended: 'Dein Abo ist zu Ende, deshalb pausiert dein Sponsor jetzt leider.',
    kept: 'Es wurde nichts gelöscht, und alles, worüber ihr gesprochen habt, ist noch da.',
    again: (p) => `Wenn du${p ? ` mit deinem gewählten Tarif, ${p},` : ''} weitermachen möchtest, starte ihn hier wieder:`,
    person: 'Antworte auf diese Nachricht, dann hilft dir ein Mensch, ihn wieder zu starten.',
    per: { month: 'pro Monat', year: 'pro Jahr' },
    web: 'Dein Abo ist zu Ende, deshalb pausiert dein Sponsor. Es wurde nichts gelöscht. Schreib deinem Sponsor auf WhatsApp, dann bekommst du den Link, um deinen Tarif wieder zu starten.',
  },
};

/* "$49 a year". Read off the plan Stripe has for them, never typed in. */
function priceText(plan, lang = 'en') {
  if (!plan || typeof plan.amount !== 'number' || !plan.interval) return null;
  const v = (plan.amount / 100).toFixed(2).replace(/\.00$/, '');
  const cur = String(plan.currency || 'USD').toUpperCase();
  const amount = cur === 'USD' ? `$${v}` : `${v} ${cur}`;
  const per = PAUSED[lang] && PAUSED[lang].per[plan.interval];
  return per ? `${amount} ${per}` : `${amount} a ${plan.interval}`;
}

/* ─── A paused person in trouble is answered ─────────────────────────────────
   Paying never stands between somebody and a reply on the night they need one.
   Three ways through, in order: they were let through in the last 24 hours (a
   crisis is a conversation, not one message), the words say it plainly, or the
   model reads it as trouble, in any language. If the model cannot be asked,
   they are let through: the wrong side to be wrong on is silence.

   RISK_STRONG is the same list as its twin in server.js, which reads the same
   messages for the crisis protocol. test-pause-unpaid.js fails if they part. */
const RISK_STRONG = /\b(?:(?:don'?t|do not|can'?t|cannot) see (?:a|any) way out|no way out|can'?t go on|cannot go on|want(?:ed)? to die|wanna die|wish i (?:was|were) dead|kill(?:ing)? myself|end(?:ing)? (?:it all|my life|things)|better off (?:dead|without me)|don'?t want to (?:be here|live|be alive|wake up)|no reason to (?:live|go on)|suicid\w*|having (?:those|these|suicidal) thoughts|(?:the|those|these) thoughts? (?:has|have|is|are) been there)\b/i;
const OPEN_FOR_MS = 24 * 60 * 60 * 1000;

let client = null;
async function readsAsTrouble(text) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!client) {
    const Anthropic = require('@anthropic-ai/sdk');
    client = require('./spend').instrument(new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: 8000, maxRetries: 1 }), 'access');
  }
  const res = await client.beta.messages.create({
    model: 'claude-opus-5',
    max_tokens: 60,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    thinking: { type: 'disabled' },
    output_config: {
      effort: 'low',
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: { trouble: { type: 'boolean' } },
          required: ['trouble'],
          additionalProperties: false,
        },
      },
    },
    system: 'You read one message somebody in addiction recovery sent to their sponsor, in any language. trouble: true if they may be in danger or need somebody now: thoughts of suicide or self-harm, wanting to die or not be here, an overdose or medical emergency, violence or abuse, being unsafe, a relapse happening now, or being about to drink, use or act out. Also true if you are unsure. False for ordinary conversation, step work, or a feeling with no sign of danger. Also false for questions or complaints about the sponsor being paused, not answering, their plan or the price, when that is all the message says.',
    messages: [{ role: 'user', content: text }],
  });
  if (res.stop_reason !== 'end_turn') return null;
  return JSON.parse(res.content.find((b) => b.type === 'text').text).trouble;
}

async function needsSponsorNow(userId, text, { db, now = new Date(), read = readsAsTrouble } = {}) {
  const t = String(text || '').trim();
  try {
    const events = await db.getEvents(userId, 30);
    const open = (events || []).find((e) => e.event === 'access_opened_for_crisis');
    if (open && now - new Date(open.created_at) < OPEN_FOR_MS) return true;
  } catch { return true; }
  if (!t) return false;
  let yes = RISK_STRONG.test(t);
  if (!yes) {
    const said = await read(t).catch((e) => {
      console.warn(`[access] could not read a paused person's message, letting it through: ${e.message}`);
      return null;
    });
    if (said === null || said === undefined) return true;
    yes = said === true;
  }
  if (yes) await db.recordEvent(userId, 'access_opened_for_crisis', {}, 'access').catch(() => {});
  return yes;
}

/* The same pause on the website chat, which otherwise stayed open to somebody
   paused on WhatsApp (29 Dec). No name, price or link in the answer: this chat
   takes the id on trust, so it must not hand out anything personal. */
const WEB_PAUSED = 'Your subscription has ended, so your sponsor is paused. Nothing is deleted. Write to your sponsor on WhatsApp and you will get the link to start your plan again.';
async function webPause(userId, message, { db, ...opts } = {}) {
  try {
    const state = await accessState(userId, { db, ...opts });
    if (state.allowed || await needsSponsorNow(userId, message, { db, ...opts })) return null;
    const lang = await require('./language').languageOf(db, userId).catch(() => 'en');
    return { reason: 'paused', message: (PAUSED[lang] && PAUSED[lang].web) || WEB_PAUSED };
  } catch (e) {
    console.warn(`[access] website pause check failed, letting them through: ${e.message}`);
    return null;
  }
}

/* True when we have already said this to them today. Read off account_events so
   it survives a restart, the same way the notices dedupe does. */
async function toldRecently(userId, { db, now = new Date() } = {}) {
  try {
    const events = await db.getEvents(userId, 10);
    const last = (events || []).find((e) => e.event === 'access_paused_notice');
    if (!last) return false;
    return (now - new Date(last.created_at)) < REMIND_EVERY_MS;
  } catch {
    // Cannot tell: say nothing rather than risk repeating it.
    return true;
  }
}

module.exports = { webPause, accessState, appliesTo, needsSponsorNow, pausedText, priceText, toldRecently, enabled: ON, REMIND_EVERY_MS, RISK_STRONG };
