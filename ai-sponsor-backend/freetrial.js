/* ─── One free month per person ──────────────────────────────────────────────
   Mariam, 29 Dec 2026: "make sure a person doesn't register again with the
   same email or phone number to get access again". Now that a sponsor pauses
   when somebody cancels, signing up a second time was the way round it: a new
   card trial, a free group code, or simply coming back from the page that says
   "paid", which the server used to believe.

   Somebody who had a plan and ended it can always come back. They pay from the
   start instead of getting another 30 days.

   Matched on the email or the phone number, in our own table and, for the
   email, in Stripe too, so an account that was deleted still counts. Beta
   members are never touched. Anything that cannot be looked up counts as "no":
   a second free month costs $5, turning away somebody new costs the person. */

const digits = (p) => String(p || '').replace(/\D/g, '');

/* null, or { live, sameEmail, userId, ended }
     live       they have a plan running now
     sameEmail  it is on this very email (not only on the same phone)
     userId     the account that holds it, when the email matches
     ended      the plan that is over (stripe.getEndedPlan), latest first */
async function pastPlan({ email, phone }, { db, stripe }) {
  try {
    const mail = String(email || '').trim().toLowerCase();
    const rows = db && db.enabled ? await db.findByEmailOrPhone(mail, digits(phone)) : [];
    if (rows.some((r) => r.access === 'Beta')) return null;
    const same = (r) => String(r.email || '').trim().toLowerCase() === mail;

    const held = rows.filter((r) => r.stripe_subscription_id);
    const known = await Promise.all(held.map(async (r) => ({
      row: r, plan: await stripe.getEndedPlan(r.stripe_subscription_id),
    })));
    const onEmail = mail ? await stripe.findEndedPlans(mail) : { live: false, ended: [] };

    const running = known.find((k) => k.plan && k.plan.live);
    if (onEmail.live || running) {
      return { live: true, sameEmail: onEmail.live || same(running.row), userId: null, ended: null };
    }
    const ended = [...known.map((k) => k.plan), ...onEmail.ended]
      .filter((p) => p && !p.live && p.plan)
      .sort((a, b) => (b.accessUntil || 0) - (a.accessUntil || 0))[0];
    if (!ended) return null;
    const owner = held.find(same);
    return { live: false, sameEmail: !!owner, userId: owner ? owner.user_id : null, ended };
  } catch (e) {
    console.warn(`[free-trial] could not check for an earlier plan, carrying on: ${e.message}`);
    return null;
  }
}

const HAD_PLAN_CODE = "You've already had a plan with us, so a free code won't work here. You can start your plan again below.";
const PHONE_HAS_PLAN = 'This phone number already has a plan. Open WhatsApp and write to your sponsor, or sign up with the same email as before.';

module.exports = { pastPlan, HAD_PLAN_CODE, PHONE_HAS_PLAN };
