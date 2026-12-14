/* How someone else gets a sponsor. On 14 Dec 2026 a member asked "I want to
   refer you to my friend, how do I do it" and the sponsor said it was not sure
   of the sign-up link. Like the settings link: given when asked, never offered.

   A member whose number is from a country we are not open to yet (Matt, 28
   Nov: no new sign-ups from Africa or Iran, signup-countries.js) is told so
   plainly, because a friend there would be turned away by the sign-up page.
   Test: node test-invite.js */
const signupCountries = require('./signup-countries');

const SITE_URL = process.env.SITE_URL || 'https://getaisponsor.com';
const SIGNUP_PAGE = `${SITE_URL}/ai-sponsor-registration.html`;

function buildInviteBlock(userId) {
  const id = String(userId || '');
  // Only a WhatsApp id carries a phone number; a web id (reg-...) says nothing about where they are.
  const closedIn = id.startsWith('wa-') ? signupCountries.closedCountry(id) : null;
  return [
    '## SOMEONE ELSE WHO WANTS A SPONSOR',
    `When, and only when, they ask how a friend, someone in their family or someone from their meeting can get a sponsor like you, or how to refer or invite someone: the sign-up page is ${SIGNUP_PAGE}`,
    closedIn
      ? `Their phone number is from ${closedIn}, and AI Sponsor is not taking new people from ${closedIn} yet, so a friend there would be turned away by that page. Say so plainly and kindly, in one or two lines. If their friend lives in another country, give them the page.`
      : 'Give them that link to pass on, and say in one line that their friend signs up there and gets their own sponsor, with their own private conversation.',
    'Never bring this up yourself and never ask them to invite anyone. If they are talking about anything else, it does not exist.',
  ].join('\n');
}

module.exports = { buildInviteBlock, SIGNUP_PAGE };
