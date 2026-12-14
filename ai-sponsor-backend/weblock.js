/* The website chat, locked the same way as WhatsApp.

   WhatsApp answers a new number from a country we are not open to once with
   "not available in your country yet", then stays silent, and the sign-up page
   refuses those numbers. The website chat had no lock at all: /api/chat,
   /api/session and /api/first-message answered any id, so anyone could open
   ai-sponsor-chat.html and talk to the sponsor without signing up. On 14 Dec,
   after the member Matt asked us to lock out (9 Dec) turned out to have a
   second number, Mariam: "lock the web too".

   The rule: the website chat answers only someone who has an account. Sign-up
   is where the country rule already lives, so a person from a closed country,
   or a deleted one, has no account and is told to sign up (and the sign-up
   page tells them it is not open where they are). Members who already have an
   account keep their sponsor here exactly as they do on WhatsApp.

   Nobody used the website chat in the 30 days before this (every conversation
   was on WhatsApp), and no one used it without signing up in 60 days.
   Team test runs that send the admin key are let through.
   Test: node test-weblock.js */
const invite = require('./invite');

const NOT_SIGNED_UP = `To talk to your sponsor, sign up first: ${invite.SIGNUP_PAGE}`;
// The sign-up page writes the account a moment after it answers, so a brand
// new member's first message can arrive first. One second look, then the answer.
const SECOND_LOOK_MS = 1500;

async function refusal(userId, { db, adminOk = false, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (adminOk) return null;
  // Without a database there is nothing to check against (local runs).
  if (!db || !db.enabled || typeof db.getUser !== 'function') return null;
  const id = String(userId || '');
  try {
    if (await db.getUser(id)) return null;
    await wait(SECOND_LOOK_MS);
    if (await db.getUser(id)) return null;
  } catch (e) {
    // A database blip never locks a member out.
    console.warn('[weblock] could not check the account, letting it through:', e.message);
    return null;
  }
  return { reason: 'not_signed_up', message: NOT_SIGNED_UP };
}

// For the log: a WhatsApp id shows only its last four digits.
function maskId(userId) {
  return String(userId || '').replace(/\+?\d{6,}/g, (x) => '…' + x.slice(-4));
}

module.exports = { refusal, maskId, NOT_SIGNED_UP, SECOND_LOOK_MS };
