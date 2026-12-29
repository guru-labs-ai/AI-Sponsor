/* ─── AI Sponsor → Slack alerts ───────────────────────────────────────────────
   Sign-ups and Stripe events: #realtime-alerts (Matt's command center).
   Meeting reports and deletion replies: #ai-sponsor-updates.

   The product-side twin of the Zapier "NEW CUSTOMER ALERT" zap that serves DRM
   from the shared Stripe account.

   Why this lives here and not in Zapier:

   1. A Zapier zap sits on the Stripe account, which is shared by every Guru
      product, so it cannot reliably tell an AI Sponsor event from a DRM one.
      This module runs behind belongsToAiSponsor(), so it only ever sees ours.

   2. Both AI Sponsor plans open with a 30-day trial, so checkout takes $0.
      The DRM zap prints "NEW CUSTOMER ALERT" with a plan amount on a $0 trial
      invoice, which read as a closed sale on 30 Aug 2026 when it was not one.
      Every message here says in words whether money actually moved.

   3. Most of what matters on this product never touches Stripe at all. The
      founding cohort registers with a free code, so a Stripe-only alert would
      have shown nothing for the entire launch.

   Sends are fire-and-forget: an alert must never fail a registration or make us
   return non-2xx to Stripe (which would trigger three days of retries).

   Setup: SLACK_BOT_TOKEN (the "AI Sponsor Metrics" app, already used by the
   north-star post) and SLACK_ALERTS_CHANNEL. The bot has to be invited to the
   channel first, otherwise Slack answers channel_not_found. Unset = no-op, so
   this is inert until both are set.

   Deliberately NOT included in any message: programme, recovery stage, what
   brought them here, or anything they have said to their sponsor. The channel
   has an external contractor in it, and none of that is needed to know a sale
   happened. Name and email match what the DRM alerts already show.
──────────────────────────────────────────────────────────────────────────── */

// One shared definition of "came from" and "which page", so an alert and the
// dashboard can never tell different stories.
const { sourcePhrase, pageLabel } = require('./db');
const { isQaTest } = require('./qatest'); // QA Guru's test inbox is not a person

const SLACK_POST_MESSAGE = 'https://slack.com/api/chat.postMessage';
const DEFAULT_CHANNEL = 'C0BQYBMJPP0'; // #ai-sponsor-updates

/* Sign-ups and every Stripe event go to Matt's company command center,
   #realtime-alerts (his ask, 20 Oct 2026: "signups, trials, purchases,
   cancellations, failed payments... for any/all products"). They MOVED there,
   they are not copied: Mariam, 9 Nov, "reroute what we already have". The two
   alerts that are jobs for the AI Sponsor team (a meeting that did not work,
   a reply during a pending deletion) stay in #ai-sponsor-updates.
   SLACK_CUSTOMER_CHANNEL overrides the command center channel. */
const CUSTOMER_CHANNEL = 'C0CANT8BT17'; // #realtime-alerts

// Mariam, Matt. Money and failures only, so the mention still means something.
const MENTIONS = '<@U0B8NJSJYQH> <@U07212P3QNS>';

const GHL_LOCATION = process.env.GHL_LOCATION_ID || 'Mgfec8mT0vXxyhp9SizK';

/* Stripe deals in unix seconds, our own rows in Date objects. Everything is
   printed in UTC with the zone named, because the team reads these across four
   timezones and "29 September" alone is ambiguous about when we charge. */
function fmtDate(value) {
  if (value === null || value === undefined) return null;
  const d = typeof value === 'number' ? new Date(value * 1000) : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
}

function fmtMoney(cents, currency) {
  const amount = (Number(cents || 0) / 100).toFixed(2);
  return `$${amount} ${String(currency || 'usd').toUpperCase()}`;
}

function ghlLink(contactId) {
  return contactId
    ? `<https://app.gohighlevel.com/v2/location/${GHL_LOCATION}/contacts/detail/${contactId}|View in GHL>`
    : null;
}

function who({ name, email }) {
  const n = (name || '').trim();
  const e = (email || '').trim();
  if (n && e) return `${n} (${e})`;
  return n || e || 'unknown person';
}

/* Matt, 20 Oct, for #realtime-alerts: every alert shows "severity, ... a
   source link, and who or which agent owns the next action". AI Sponsor's
   owner is Mariam. Severity is one of two words, so it reads at a glance:
   "Info" (nothing to do) or "Needs attention" (someone should act). */
const OWNER = 'Mariam';
function triage(severity) {
  return `*Severity:* ${severity} · *Owner:* ${OWNER}`;
}

function stripeLink(kind, id) {
  if (!id || !/^(cus|in)_[A-Za-z0-9]+$/.test(String(id))) return null;
  const test = /^(sk|rk)_test_/.test(process.env.STRIPE_SECRET_KEY || '') ? '/test' : '';
  const label = kind === 'invoices' ? 'Open the invoice in Stripe' : 'Open the customer in Stripe';
  return `<https://dashboard.stripe.com${test}/${kind}/${id}|${label}>`;
}

/* Matt, 31 Oct: he wants to message people himself when they start a trial,
   pay, fail a payment or cancel. The number opens a WhatsApp chat in one tap. */
function phoneLine(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 7 ? `*Phone:* <https://wa.me/${digits}|+${digits}> (tap to WhatsApp them)` : null;
}

/* Where this person came from, in words, in as much detail as we hold.

   Rewritten 12 Nov 2026 after Matt read "Came from: Google / Referrer:
   google.com / Landed on: / / First seen: 2026-10-01T08:15:42.120Z" and had to
   ask what it meant. Every line now answers a question without a lookup:
     Found us:          how and when they first arrived (first touch)
     First page:        the page they saw first, by name
     Came back through: what brought them back for the visit they signed up
                        on, only when that was a different visit

   The source wording comes from db.sourcePhrase(), built on resolveSource(),
   the same rule the dashboard groups on. Honesty rule, inherited from it: no
   browser data at all means Unknown, never "no source given". The second is a
   claim that a browser visited us; Unknown is the truth when a WhatsApp
   arrival or an import reached us with no page behind it.

   Ad clicks still get their own line when one exists: fbclid or gclid is the
   only proof a paid click produced this person, and on a 30-day trial it is
   the only thing still around when the money lands.

   { relative: true } adds "(22 days ago)" to the first visit. Only for alerts
   sent at sign-up: on the day-31 payment "ago" would be measured from the
   wrong moment. */
const SAME_VISIT_MS = 30 * 60 * 1000;

function sourceLines(attribution, { relative = false } = {}) {
  const raw = attribution && typeof attribution === 'object' ? attribution : null;
  if (!raw || !Object.keys(raw).length) {
    return ['*Found us:* Unknown (no website visit reached us)'];
  }

  /* Two shapes reach this function and they are not the same. The browser posts
     camelCase to /register; Stripe hands back the subscription metadata, which
     is snake_case and flat because that is how it was written at checkout.
     Reading only one shape would silently label every paying customer
     "Unknown", which is the exact failure this alert exists to prevent. */
  const a = {
    utmSource: raw.utmSource || raw.utm_source || '',
    utmMedium: raw.utmMedium || raw.utm_medium || '',
    utmCampaign: raw.utmCampaign || raw.utm_campaign || '',
    referrer: raw.referrer || '',
    landing: raw.landing || '',
    title: raw.title || raw.landing_title || '',
    firstSeen: raw.at || raw.firstSeen || raw.first_seen || '',
    fbclid: raw.fbclid || '',
    gclid: raw.gclid || '',
  };
  const rv = raw.visit && typeof raw.visit === 'object' ? raw.visit : {};
  const v = {
    utmSource: rv.utmSource || raw.visit_utm_source || '',
    utmMedium: rv.utmMedium || raw.visit_utm_medium || '',
    utmCampaign: rv.utmCampaign || raw.visit_utm_campaign || '',
    referrer: rv.referrer || raw.visit_referrer || '',
    landing: rv.landing || raw.visit_landing || '',
    title: rv.title || raw.visit_title || '',
    at: rv.at || raw.visit_at || '',
  };

  const firstMs = Date.parse(a.firstSeen);
  let when = '';
  if (!Number.isNaN(firstMs)) {
    when = `, ${fmtDate(new Date(firstMs))}`;
    if (relative) {
      const days = Math.floor((Date.now() - firstMs) / 86400000);
      if (days >= 1) when += ` (${days} day${days === 1 ? '' : 's'} ago)`;
    }
  }

  // The visit they signed up on, only when it is not the first one again.
  const visitMs = Date.parse(v.at);
  const cameBack = Boolean(v.landing) && !Number.isNaN(visitMs) && !Number.isNaN(firstMs)
    && visitMs - firstMs > SAME_VISIT_MS;

  const utms = [
    a.utmSource ? `source ${a.utmSource}` : null,
    a.utmMedium ? `medium ${a.utmMedium}` : null,
    a.utmCampaign ? `campaign ${a.utmCampaign}` : null,
  ].filter(Boolean);

  const paidClick = a.fbclid ? 'Meta (fbclid)' : a.gclid ? 'Google (gclid)' : null;
  const firstPage = pageLabel(a.landing, a.title);

  return [
    `*Found us:* ${sourcePhrase(a)}${when}`,
    firstPage ? `*First page:* ${firstPage}` : null,
    cameBack
      ? `*Came back through:* ${sourcePhrase(v)}, ${fmtDate(new Date(visitMs))}, landing on ${pageLabel(v.landing, v.title)}`
      : null,
    utms.length ? `*Campaign:* ${utms.join(', ')}` : null,
    paidClick ? `*Paid click:* ${paidClick}, so this one can be attributed to an ad` : null,
  ].filter(Boolean);
}

function opsChannel() {
  return process.env.SLACK_ALERTS_CHANNEL || DEFAULT_CHANNEL;
}

function customerChannel() {
  return process.env.SLACK_CUSTOMER_CHANNEL || CUSTOMER_CHANNEL;
}

/* `extra` goes into the Slack call as is: the status check uses it to answer
   in an alert's thread (thread_ts) and still show in the channel
   (reply_broadcast). */
async function send(lines, channelOverride, extra = {}) {
  const token = process.env.SLACK_BOT_TOKEN;
  const channel = channelOverride || opsChannel();
  if (!token) return { ok: false, skipped: 'no SLACK_BOT_TOKEN' };

  const text = lines.filter(Boolean).join('\n');
  const res = await fetch(SLACK_POST_MESSAGE, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({ channel, text, unfurl_links: false, unfurl_media: false, ...extra }),
  });
  const body = await res.json().catch(() => ({}));
  // Slack answers 200 with ok:false for real failures (channel_not_found,
  // not_in_channel, invalid_auth), so the status code alone proves nothing.
  if (!body.ok) throw new Error(`Slack rejected the alert: ${body.error || 'unknown'}`);
  return body;
}

/* The public surface. Each returns a promise that never rejects: callers are
   in the middle of a registration or a Stripe webhook and must not be taken
   down by Slack being unreachable. */
function safe(build) {
  return (payload = {}) =>
    Promise.resolve()
      .then(() => send(build(payload)))
      .catch((e) => {
        console.warn('[alerts] not delivered:', e.message);
        return { ok: false, error: e.message };
      });
}

/* The same, for alerts that belong in the command center. If Slack refuses
   that channel (most likely the bot was never invited, which Slack reports as
   channel_not_found), the alert falls back to #ai-sponsor-updates with a note
   saying why, so a payment is never lost to a channel setting. */
async function sendCustomer(lines, extra = {}) {
  try {
    return await send(lines, customerChannel(), extra);
  } catch (e) {
    if (customerChannel() === opsChannel()) throw e;
    console.warn('[alerts] command center refused, falling back:', e.message);
    return send([
      ...lines,
      `_Meant for #realtime-alerts, but Slack said: ${e.message}. Type /invite @AI Sponsor Metrics there._`,
    ], opsChannel()).catch((e2) => {
      throw new Error(`${e.message}; fallback also failed: ${e2.message}`);
    });
  }
}

function safeCustomer(build) {
  return (payload = {}) =>
    Promise.resolve()
      .then(() => sendCustomer(build(payload)))
      .catch((e) => {
        console.warn('[alerts] not delivered:', e.message);
        return { ok: false, error: e.message };
      });
}

/* A support ticket from the site's form. Moved to #realtime-alerts on 9 Nov
   (Matt's list for that channel names "support tickets"). It pings the two
   people who answer them. QA Guru's test tickets still post nothing (Mariam,
   9 Nov); the ticket itself is saved in GHL either way. */
const SUPPORT_MENTIONS = '<@U0B8NJSJYQH> <@U08V21E9Q8Z>'; // Mariam, Mubashir (Abdul off, Matt 6 Nov)
const supportTicketAlert = safeCustomer(({ name, email, subject, message, contactId }) => [
  ':envelope_with_arrow: *New AI Sponsor support ticket*',
  SUPPORT_MENTIONS,
  `*From:* ${name || '(no name)'} (${email || 'no email'})`,
  `*Subject:* ${subject || '(none)'}`,
  `*Message:* ${message || '(none)'}`,
  triage('Needs attention'),
  ghlLink(contactId),
]);

function supportTicket(payload = {}) {
  if (isQaTest(payload.email)) {
    console.log('[support] QA Guru test ticket: no Slack message');
    return Promise.resolve({ ok: true, skipped: 'qa-test' });
  }
  return supportTicketAlert(payload);
}

/* Real beta members and people who joined with a timed group code (AAFOUNDER,
   NAFOUNDER, shared through the meetings outreach) are both stored as 'Beta'.
   Mariam, 19 Dec 2026: the alert must say which one it is. A code with a
   length (codeDays) is a group code; everything else on Beta is real beta. */
function accessLine({ access, code, codeDays }) {
  if (access !== 'Beta') return `*Access:* ${access || 'Unpaid'}`;
  if (code && codeDays) {
    const program = (/^([A-Z]+)FOUNDER$/i.exec(code) || [])[1];
    const group = program ? `${program.toUpperCase()} group code` : `${code} group code`;
    return `*Access:* Free for ${codeDays} days with the ${group} from the meetings outreach. Not a beta member.`;
  }
  return '*Access:* Beta member (real beta, free)';
}

/* Programs the sponsor has its own notes for in the master prompt (server.js,
   Program-Specific Knowledge), as the sign-up form sends them: the card codes,
   or what somebody typed under "In a program not listed". Anything else typed
   there is a program the sponsor knows nothing specific about yet.
   Mariam, 19 Dec 2026, after a Cocaine Anonymous member signed up with no CA
   notes: alert so it can be added before they talk much, and "just say other"
   on the alert. The program itself is never named in Slack: the channel has
   people outside the company in it, and a program next to a name is a
   recovery detail. ⚠️ When a program gets its own notes, add it here too. */
const KNOWN_PROGRAM = new RegExp('^(' + [
  'aa', 'alcoholics anonymous',
  'na', 'narcotics anonymous',
  'al-?\\s?anon', 'alateen', 'al-?anon\\s*/\\s*alateen',
  'oa', 'overeaters anonymous',
  'da', 'debtors anonymous',
  'bda', 'business debtors anonymous',
  'ga', 'gamblers anonymous',
  'ua', 'underearners anonymous',
  'wa', 'workaholics anonymous',
  'aca', 'adult children of alcoholics(\\s+(and|&)\\s+dysfunctional families)?',
  'slaa', 'sex and love addicts anonymous',
  'ca', 'c\\.a\\.', 'cocaine anonymous',
  'unsure', 'new / not sure',
].join('|') + ')$', 'i');
function hasOtherProgram(programField) {
  return String(programField || '').split(',').map((s) => s.trim()).filter(Boolean)
    .some((p) => !KNOWN_PROGRAM.test(p));
}

/* Someone finished onboarding. The only alert that fires for the founding
   cohort, who pay nothing and so produce no Stripe event whatsoever. */
const registeredAlert = safeCustomer(({
  name, email, phone, access, sponsorName, delivery, contactId, returning, attribution,
  code, codeDays, otherProgram,
}) => [
  // Tagged, so it reaches Mariam before they have talked much (19 Dec).
  (otherProgram ? '<@U0B8NJSJYQH> ' : '') + (returning
    ? ':arrows_counterclockwise: *AI Sponsor · Returning person re-registered*'
    : ':wave: *New AI Sponsor registration*'),
  `*Who:* ${who({ name, email })}`,
  phone ? `*Phone:* ${phone}` : null,
  accessLine({ access, code, codeDays }),
  // Which group's code, so AA and NA sign-ups can be told apart at a glance.
  code ? `*Code:* ${code}${codeDays ? ` (${codeDays} days free)` : ''}` : null,
  ...sourceLines(attribution, { relative: true }),
  sponsorName ? `*Sponsor named:* ${sponsorName}` : null,
  delivery ? `*Talking on:* ${delivery}` : null,
  otherProgram ? '*Program:* Other, one the sponsor has no notes for yet' : null,
  access === 'Beta'
    ? 'Free code redeemed, so no money is involved and Stripe never sees this one.'
    : 'No money involved at registration.',
  triage(otherProgram ? 'Needs attention' : 'Info'),
  ghlLink(contactId),
]);

/* QA Guru's test sign-ups post nothing at all. Mariam, 9 Nov 2026: "can we
   just stop getting these messages". The contact is still saved in GHL,
   tagged qa-test, so the test can check its own run, and each one leaves a
   line in the Render log. */
function registered(payload = {}) {
  if (isQaTest(payload.email)) {
    console.log('[alerts] QA Guru test sign-up: no Slack alert');
    return Promise.resolve({ ok: true, skipped: 'qa-test' });
  }
  return registeredAlert(payload);
}

/* The WhatsApp message that greets a new sign-up could not be delivered, so
   they are waiting for a sponsor that never wrote (signupfailed.js, 15 Dec
   2026). The number is plain text here, not phoneLine's tap-to-WhatsApp link:
   WhatsApp is the thing that does not work for this person. */
const MARIAM = '<@U0B8NJSJYQH>';
const NOT_ON_WHATSAPP = '131026'; // Meta: "Message undeliverable"
const welcomeFailed = safeCustomer(({ name, email, phone, contactId, errorCode, errorTitle }) => [
  ':warning: *AI Sponsor · WhatsApp welcome did not arrive*',
  MARIAM,
  `*Who:* ${who({ name, email })}`,
  phone ? `*Phone:* ${phone}` : null,
  String(errorCode || '') === NOT_ON_WHATSAPP
    ? '*Why:* WhatsApp could not deliver to this number. Most likely it is not on WhatsApp, or it has a typo.'
    : `*Why:* WhatsApp said "${String(errorTitle || 'no reason given').slice(0, 200)}"${errorCode ? ` (${errorCode})` : ''}.`,
  '*What to do:* email them. To start, they need WhatsApp on this number, or to send us the number that has it. They have not written to their sponsor yet, but they still might: the last sign-up screen has a button for it.',
  triage('Needs attention'),
  ghlLink(contactId),
]);

/* Card accepted, trial open. This is the one the DRM zap gets wrong. */
/* otherPlans: any OTHER live AI Sponsor plan on the same email. On 12 Nov 2026
   a customer went through checkout twice eleven minutes apart and held two trials
   on one card, so they would have paid $10 on 12 Dec for one account. Checkout
   now refuses a second plan (server.js), so this line is the backstop for
   whatever still gets through, such as a lookup that failed open. It turns
   the alert into a job, because someone has to cancel one. */
/* Somebody who had cancelled started their plan again. No new free month, so
   the trial alert's words would all be wrong. */
const planRestarted = safeCustomer(({ name, email, phone, plan, firstChargeAt, customerId }) => [
  ':leftwards_arrow_with_hook: *AI Sponsor · Came back, plan started again*',
  `*Who:* ${who({ name, email })}`,
  phoneLine(phone),
  `*Plan:* ${plan === 'annual' ? '$49/year' : '$5/month'}, the one they had before. No new free trial.`,
  firstChargeAt
    ? `*First charge:* ${fmtDate(firstChargeAt)}, when the time they already had runs out.`
    : 'Charged today. The PAID alert follows when the money moves.',
  triage('Info'),
  stripeLink('customers', customerId),
]);

const trialStarted = safeCustomer(({
  name, email, phone, plan, firstChargeAt, attribution, customerId, otherPlans,
}) => {
  const others = Array.isArray(otherPlans) ? otherPlans.filter((o) => o && o.id) : [];
  const listed = others
    .map((o) => `${o.id} (${o.status}${o.created ? `, since ${fmtDate(o.created)}` : ''})`)
    .join(', ');
  return [
    ':credit_card: *AI Sponsor · Trial started, card on file*',
    `*Who:* ${who({ name, email })}`,
    phoneLine(phone),
    `*Plan:* ${plan === 'annual' ? '$49/year' : '$5/month'} after a 30 day free trial`,
    '*Charged today:* $0.00. This is not a sale yet.',
    firstChargeAt ? `*First charge:* ${fmtDate(firstChargeAt)}` : null,
    others.length
      ? `:warning: *This email already has ${others.length === 1 ? 'another live plan' : `${others.length} other live plans`}:* ${listed}. They will be charged twice unless one is cancelled in Stripe.`
      : null,
    ...sourceLines(attribution, { relative: true }),
    'Stripe validated the card before the trial opened, so it is real and chargeable.',
    triage(others.length ? 'Needs attention' : 'Info'),
    stripeLink('customers', customerId),
  ];
});

/* Real money, for the first time in the funnel. */
const paid = safeCustomer(({
  name, email, phone, plan, amount, currency, billingReason, invoiceId, attribution,
}) => [
  ':moneybag: *AI Sponsor · PAID. Money actually moved.*',
  MENTIONS,
  `*Who:* ${who({ name, email })}`,
  phoneLine(phone),
  `*Amount:* ${fmtMoney(amount, currency)}`,
  `*Plan:* ${plan || 'unknown'}`,
  /* The ad click that produced this customer, written at checkout 30 days ago
     and carried here by Stripe. Meta's attribution window is 7 days, so by the
     time this fires the ad platforms have long since stopped claiming it. This
     line is the only place the connection still exists. */
  ...sourceLines(attribution),
  billingReason === 'subscription_cycle'
    ? '*What this is:* a 30 day trial converting, or a renewal.'
    : `*What this is:* ${billingReason || 'unknown billing reason'}.`,
  invoiceId ? `*Invoice:* ${invoiceId}` : null,
  triage('Info'),
  stripeLink('invoices', invoiceId),
]);

/* Somebody told the sponsor a meeting it gave them did not work. Our list is a
   copy of each directory, so this is how a dead room comes to light. Nobody
   is named: the meeting is what needs checking, not the person. */
const meetingProblem = safe(({ name, program, what, fix, link, source, checkLink }) => [
  ':warning: *A meeting did not work for someone*',
  `*Meeting:* ${name || 'unknown'}${program ? ` (${program})` : ''}`,
  what ? `*What they said:* ${what}` : null,
  fix ? `*Right details they gave:* ${fix}` : null,
  link ? `*Link:* ${link}` : null,
  source ? `*Listing:* ${source}` : null,
  '*Now:* the sponsor stops offering it until somebody checks it, or its listing is updated in the directory.',
  checkLink ? `*Check it:* <${checkLink}|open the meetings to check>` : null,
]);

/* Three days before we take the first $5. The window to save the customer. */
const trialEnding = safeCustomer(({ name, email, phone, trialEnd, customerId, plan }) => [
  ':hourglass_flowing_sand: *AI Sponsor · Trial ends in 3 days*',
  `*Who:* ${who({ name, email })}`,
  phoneLine(phone),
  trialEnd ? `*First charge:* ${fmtDate(trialEnd)}${plan === 'annual' ? ', $49 for the year' : plan === 'monthly' ? ', $5 for the month' : ''}` : null,
  'They have not paid anything yet. Last chance to reach them before we do.',
  triage('Info'),
  stripeLink('customers', customerId),
]);

const paymentFailed = safeCustomer(({
  name, email, phone, attemptCount, amount, currency, nextAttemptAt, invoiceId, customerId,
}) => [
  ':warning: *AI Sponsor · Payment failed*',
  MENTIONS,
  `*Who:* ${who({ name, email })}`,
  phoneLine(phone),
  amount ? `*Amount:* ${fmtMoney(amount, currency)}` : null,
  `*Attempt:* ${attemptCount || 1}. Stripe will retry automatically${fmtDate(nextAttemptAt) ? ` on ${fmtDate(nextAttemptAt)}` : ''}.`,
  triage('Needs attention'),
  stripeLink('invoices', invoiceId) || stripeLink('customers', customerId),
]);

/* Mariam, 10 Dec 2026, after Tosh and Kiki: the alert has to say who ended it
   and what they actually paid, and "Needs attention" only when somebody has to
   do something. Tosh's read "They cancelled during the 30 day free trial" when
   the team had cancelled it in Stripe, and Kiki's read "they cancelled after
   the free trial ended" when what mattered was that they had paid $5.

   endedBy comes from stripe.endedBy(): which of our own doors the cancel came
   through, or that it came from Stripe itself. Left out when Stripe did not
   say. paid is stripe.paidSoFar(): what this subscription took, net of
   refunds. When it could not be read, the older trial wording stands in.

   Severity: a cancel is Info, because nothing has to be done about somebody
   leaving. Only an ending that means money went wrong (payments kept failing,
   a dispute with their bank) is Needs attention. */
const MONEY_WENT_WRONG = new Set(['payment-failed', 'disputed']);

function endedByLine(endedBy) {
  const { CANCELLED_BY_TEXT } = require('./stripe');
  const text = endedBy && CANCELLED_BY_TEXT[endedBy];
  return text ? `*How it ended:* ${text}` : null;
}

function paidLine(paid, duringTrial) {
  if (paid && Number.isFinite(Number(paid.paid))) {
    if (Number(paid.paid) <= 0) {
      return duringTrial === true
        ? '*Paid so far:* nothing. It ended during the 30 day free trial.'
        : '*Paid so far:* nothing.';
    }
    const refunded = Number(paid.refunded || 0);
    const refundedText = refunded > 0
      ? (refunded >= Number(paid.paid) ? ', all of it refunded' : `, of which ${fmtMoney(refunded, paid.currency)} was refunded`)
      : '';
    return `*Paid so far:* ${fmtMoney(paid.paid, paid.currency)}${refundedText}.`;
  }
  if (duringTrial === true) return '*Paid so far:* nothing. It ended during the 30 day free trial.';
  if (duringTrial === false) return '*Paid so far:* could not be read from Stripe. It ended after the free trial.';
  return null;
}

/* duringTrial answers the first thing Matt asked about a cancel (31 Oct): had
   they paid, or were they still on the free trial? Left out when unknown.

   handledAt is set when the cancel was done well before the subscription
   ended: they keep what they already had until it runs out, and Stripe only
   tells us on that last day. Lindsay (29 Nov) was cancelled on 11 Nov and her
   alert arrived 18 days later looking like a fresh cancel, so Matt asked why.
   Mariam, 30 Nov: say it was already handled and that today is the day their
   access ends. Nothing to do, so Info. A cancel that ends at once keeps the
   original wording. */
const cancelled = safeCustomer(({
  name, email, phone, keptAccess, duringTrial, handledAt, customerId, endedBy = null, paid = null,
}) => {
  const handledOn = fmtDate(handledAt);
  if (handledOn) {
    const ranOut = duringTrial === true ? 'their free trial ran out'
      : duringTrial === false ? 'the time they paid for ran out'
      : 'their subscription ran out';
    return [
      ':door: *AI Sponsor · Access ends today, cancellation already handled*',
      `*Who:* ${who({ name, email })}`,
      phoneLine(phone),
      `*Cancellation handled on:* ${handledOn}. Nothing to do now.`,
      endedByLine(endedBy),
      // No "Paid so far" line here: "the time they paid for" or "their free
      // trial" already says it, and that line is what read as a fresh cancel.
      keptAccess === 'Beta'
        ? `*Today:* ${ranOut}. Founding member, so their free access continues.`
        : `*Today:* ${ranOut}, so their access has ended and is set to Unpaid.`,
      triage(MONEY_WENT_WRONG.has(endedBy) ? 'Needs attention' : 'Info'),
      stripeLink('customers', customerId),
    ];
  }
  return [
    ':door: *AI Sponsor · Subscription cancelled*',
    `*Who:* ${who({ name, email })}`,
    phoneLine(phone),
    endedByLine(endedBy),
    paidLine(paid, duringTrial),
    keptAccess === 'Beta'
      ? 'Founding member, so their free access continues.'
      : 'Access set to Unpaid.',
    triage(MONEY_WENT_WRONG.has(endedBy) ? 'Needs attention' : 'Info'),
    stripeLink('customers', customerId),
  ];
});

/* Somebody with a deletion counting down has written back. Every leaving
   message ends by inviting exactly this reply, and the reply lands on the
   sponsor, which cannot stop a deletion. Without this line the invitation is a
   promise nothing keeps.

   The message they sent is NOT included. It is a conversation with their
   sponsor, and this channel is read by more people than need it, including an
   external contractor. Same rule as the deactivation alert. */
const leavingReply = safe(({ name, userId, scheduledFor }) => ([
  '↩️ *Somebody with a pending deletion has replied*',
  `${name || userId}`,
  `Scheduled to complete ${fmtDate(scheduledFor)}.`,
  'They were told they could reply to stop it. Somebody has to actually stop it.',
]));

module.exports = {
  registered,
  hasOtherProgram,
  welcomeFailed,
  leavingReply,
  planRestarted,
  trialStarted,
  paid,
  trialEnding,
  meetingProblem,
  paymentFailed,
  cancelled,
  supportTicket,
  // exported for the test harness (send, sendCustomer and triage also used by status.js)
  _internals: { fmtDate, fmtMoney, who, send, sendCustomer, triage, phoneLine, DEFAULT_CHANNEL, CUSTOMER_CHANNEL },
};
