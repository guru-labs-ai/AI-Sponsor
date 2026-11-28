/* ─── Countries AI Sponsor is not open to ─────────────────────────────────────
   Matt, 28 Nov 2026, in #mariam-matt: "lets not let anymore numbers from any
   africans countries or iran sign up to ai sponsor". New people only: anyone
   who already has an account keeps their sponsor ("anymore"). Whether anybody
   is removed is a separate decision, not made here.

   Matched on the phone's country calling code, because on this product the
   number is the person. All 54 countries in Africa, plus Iran. Not the French
   and British islands that share African codes (+262 Réunion and Mayotte, +290
   Saint Helena, +247 Ascension): they are not African countries.

   Three places use it:
   - the registration page (SIGNUP_CLOSED_CC in ai-sponsor-registration.html)
     stops them at the phone step, before any payment;
   - /register refuses to create the account, in case the page is bypassed;
   - WhatsApp answers a new number once with MESSAGE, then stays silent.
   test-signup-countries.js checks the page's list matches this one. */

const CLOSED = {
  20: 'Egypt', 211: 'South Sudan', 212: 'Morocco', 213: 'Algeria', 216: 'Tunisia', 218: 'Libya',
  220: 'Gambia', 221: 'Senegal', 222: 'Mauritania', 223: 'Mali', 224: 'Guinea',
  225: "Côte d'Ivoire", 226: 'Burkina Faso', 227: 'Niger', 228: 'Togo', 229: 'Benin',
  230: 'Mauritius', 231: 'Liberia', 232: 'Sierra Leone', 233: 'Ghana', 234: 'Nigeria',
  235: 'Chad', 236: 'Central African Republic', 237: 'Cameroon', 238: 'Cape Verde',
  239: 'São Tomé and Príncipe', 240: 'Equatorial Guinea', 241: 'Gabon',
  242: 'Republic of the Congo', 243: 'DR Congo', 244: 'Angola', 245: 'Guinea-Bissau',
  248: 'Seychelles', 249: 'Sudan', 250: 'Rwanda', 251: 'Ethiopia', 252: 'Somalia',
  253: 'Djibouti', 254: 'Kenya', 255: 'Tanzania', 256: 'Uganda', 257: 'Burundi',
  258: 'Mozambique', 260: 'Zambia', 261: 'Madagascar', 263: 'Zimbabwe', 264: 'Namibia',
  265: 'Malawi', 266: 'Lesotho', 267: 'Botswana', 268: 'Eswatini', 269: 'Comoros',
  27: 'South Africa', 291: 'Eritrea',
  98: 'Iran',
};

const MESSAGE = "Sorry, AI Sponsor isn't available in your country yet.";

/* The country a number belongs to, when it is one we are closed to; else null.
   `phone` counts only in international form ("+254...", "whatsapp:+254...",
   "wa-+254...", "00254..."): a bare "2035550123" is a US number typed without
   its code, not Egypt. `cc` is the code picked on the registration page.
   Calling codes are prefix-free, so at most one of the 1, 2 and 3 digit
   prefixes can be a real code. */
function closedCountry(phone, cc) {
  const code = String(cc || '').replace(/\D/g, '');
  if (code && CLOSED[code]) return CLOSED[code];
  const raw = String(phone || '').trim().replace(/^(?:whatsapp:|wa-)/i, '');
  if (!/^(?:\+|00)/.test(raw)) return null;
  const digits = raw.replace(/\D/g, '').replace(/^00/, '');
  for (const len of [1, 2, 3]) {
    const name = CLOSED[digits.slice(0, len)];
    if (name) return name;
  }
  return null;
}

/* WhatsApp tells a closed-country number once, then stays silent. In memory:
   after a restart they can get the one line again, which is harmless. */
const toldAlready = new Set();
function firstTurnAway(userId) {
  if (toldAlready.has(userId)) return false;
  toldAlready.add(userId);
  return true;
}

module.exports = { closedCountry, firstTurnAway, MESSAGE, CLOSED, _reset: () => toldAlready.clear() };
