/* ─── The Slack post when somebody asks to delete their account ──────────────
   Mariam, 10 Dec 2026, after Kiki: one request posted three identical "New AI
   Sponsor support ticket" messages (one per tap, two seconds apart), and none
   of them said that the deletion runs by itself. It read as a job, so the
   morning task sweep handed Mubashir a task that does not exist.

   So this post says, in words, what has already happened and whether anybody
   has to do anything:
     - billing: stopped, nothing to stop, or could NOT be stopped
     - their data: deletes by itself on the day, or someone has to run it
     - "Nothing to do" unless one of those needs a person, and only then are
       Mariam and Mubashir tagged

   The reason they gave is deliberately NOT here (Mariam, 1 Sep 2026): it is
   recovery detail, the channel has an external contractor in it, and it stays
   on the GHL contact where it is deleted along with them.
──────────────────────────────────────────────────────────────────────────── */

/* A repeat tap while a deletion is already counting down. db.requestDeletion
   only opens a window once (opened: true); every later tap gets the same row
   back with opened: false. Nothing new has happened, so nothing is sent. */
function isRepeatRequest(queued) {
  return !!(queued && queued.opened === false && queued.status === 'pending');
}

function fmtDay(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/* billing: 'stopped' | 'none' | 'failed' | 'untouched'
   automatic: whether the deletion sweep is switched on
   scheduledFor: the deletion date, or null when the request could not be saved */
function leavingRequestText({
  name, email, scheduledFor, automatic, billing, ghlUrl = null, mentions = '', owner = 'Mariam',
}) {
  const day = scheduledFor ? fmtDay(scheduledFor) : null;
  const realEmail = email && !/@no-email\.aisponsor$/i.test(email) ? email : null;
  const who = [name, realEmail ? `(${realEmail})` : null].filter(Boolean).join(' ') || 'unknown person';

  const billingLine = {
    stopped: '*Billing:* stopped today. They were on a paid plan.',
    none: '*Billing:* nothing to stop. They had no paid plan.',
    failed: '*Billing:* could NOT be stopped. Someone has to cancel their plan in Stripe (see the red alert about it).',
    untouched: '*Billing:* not touched, because the request could not be saved.',
  }[billing] || null;

  let dataLine;
  if (!day) {
    dataLine = '*Their data:* the request could not be saved, so nothing is scheduled. Someone has to delete it by hand.';
  } else if (automatic) {
    dataLine = `*Their data:* deletes automatically on ${day}. Nothing is removed before then.`;
  } else {
    dataLine = `*Their data:* due to be deleted on ${day}, but automatic deletion is switched off, so someone has to run it that day.`;
  }

  const needsAction = !day || !automatic || billing === 'failed';
  return [
    ':wastebasket: *AI Sponsor · Asked to delete their account*',
    needsAction ? mentions : null,
    `*Who:* ${who}`,
    billingLine,
    dataLine,
    needsAction
      ? '*Needs doing:* see above.'
      : 'Nothing to do. If they reply asking to stop it, a separate alert will say so.',
    '*Their reason:* if they gave one, it is on the GHL contact.',
    ghlUrl ? `*GHL contact:* ${ghlUrl}` : null,
    `*Severity:* ${needsAction ? 'Needs attention' : 'Info'} · *Owner:* ${owner}`,
  ].filter(Boolean).join('\n');
}

module.exports = { isRepeatRequest, leavingRequestText };
