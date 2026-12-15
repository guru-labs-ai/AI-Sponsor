/* ─── The sign-up WhatsApp message did not arrive: tell the team ─────────────
   signupmessage.js sends one WhatsApp message the moment somebody signs up.
   When WhatsApp cannot deliver it, the person sits with a card on file and a
   sponsor that never wrote, and nobody here knew: the failure was one line in
   the server log. Stevie, 15 Dec 2026: signed up, the message bounced one
   second later, and it was found an hour on, only because Mariam asked how
   the sign-up was being treated.

   A failure reaches us in one of two ways:
     - Meta takes the message, then reports "failed" on the webhook a second or
       two later (a number that is not on WhatsApp). onStatus() handles that.
     - Meta refuses it on the spot. onSendResult() handles that.

   Only the sign-up message. A weekly note or a check-in that fails is a
   different situation with its own handling, so those stay quiet here.

   One alert per person, ever. Nothing if they have already written to their
   sponsor, because then they clearly found it. Never throws: the webhook this
   runs inside also carries people's messages.
──────────────────────────────────────────────────────────────────────────── */

const EVENT = 'signup_message_failed';

/* The row that says which person a message belongs to is written without being
   waited for, so a fast failure can get here first. Look again twice. */
const LOOK_AGAIN_MS = [0, 2000, 6000];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Two copies of the same webhook can be handled at once, before either has
// been written down. This closes that gap within one running server.
const inProgress = new Set();

async function tellTeam({ db, alerts, userId, errorCode, errorTitle }) {
  if (!userId || inProgress.has(userId)) return { alerted: false, reason: 'in-progress' };
  inProgress.add(userId);
  try {
    if (await db.hasEvent(userId, EVENT).catch(() => false)) return { alerted: false, reason: 'already-told' };
    const prior = await db.getHistory(userId, 1).catch(() => null);
    if (Array.isArray(prior) && prior.length) return { alerted: false, reason: 'already-talking' };

    const person = (await db.getUser(userId).catch(() => null)) || {};
    const out = await alerts.welcomeFailed({
      name: person.name,
      email: person.email,
      phone: person.phone || String(userId).replace(/^wa-/, ''),
      contactId: person.ghl_contact_id,
      errorCode,
      errorTitle,
    });
    // Written down only once Slack has it, so a Slack outage does not use up
    // the one alert this person gets.
    if (out && out.ok) {
      await db.recordEvent(userId, EVENT, { errorCode: errorCode || null }, 'whatsapp').catch(() => {});
      return { alerted: true };
    }
    return { alerted: false, reason: 'slack-refused' };
  } finally {
    inProgress.delete(userId);
  }
}

/* Every status Meta reports comes through here; all but a failed sign-up
   message leave at the first or second line. */
async function onStatus({ db, alerts, status, waits = LOOK_AGAIN_MS }) {
  try {
    if (!status || status.status !== 'failed' || !status.wamid) return { alerted: false, reason: 'not-a-failure' };
    let owner = null;
    for (const ms of waits) {
      if (ms) await sleep(ms);
      owner = await db.outboundOwner(status.wamid);
      if (owner) break;
    }
    if (!owner) return { alerted: false, reason: 'not-tracked' }; // an ordinary chat reply
    if (owner.kind !== 'signup') return { alerted: false, reason: 'not-the-sign-up-message' };
    return await tellTeam({
      db, alerts, userId: owner.user_id, errorCode: status.errorCode, errorTitle: status.errorTitle,
    });
  } catch (e) {
    console.warn('[signup-failed] could not tell the team:', e.message);
    return { alerted: false, reason: 'error' };
  }
}

/* What sendSignupMessage() returned. 'error' is the only result that means it
   was meant to go and did not; the others are people who should not get it. */
async function onSendResult({ db, alerts, userId, result }) {
  try {
    if (!result || result.sent || result.reason !== 'error') return { alerted: false, reason: 'not-a-failure' };
    return await tellTeam({ db, alerts, userId, errorTitle: result.error });
  } catch (e) {
    console.warn('[signup-failed] could not tell the team:', e.message);
    return { alerted: false, reason: 'error' };
  }
}

module.exports = { onStatus, onSendResult, EVENT };
