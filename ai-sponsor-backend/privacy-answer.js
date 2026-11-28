/* ─── "Is this private?" gets the same first sentence, every time ────────────
   Mariam, 28 Nov 2026. Matt's review of the 20 most recent threads found the
   sponsor answering privacy questions differently from person to person. Now
   everyone who asks hears the same thing first: "Your messages are encrypted."

   True as written: messages are stored encrypted (fieldcrypto.js, AES-256-GCM)
   and only ever travel over encrypted connections. Not end-to-end, so nothing
   here claims only they can read it, and the prompt still forbids "nobody can
   see it" and "it isn't shared with anyone" (IF THEY ASK WHO CAN SEE THIS).

   The prompt asks for the sentence; withEncryptedLine() makes sure of it, the
   same way the crisis line is made sure of. English only: the question is
   recognised in English, so the reply is English too. */

const ENCRYPTED_LINE = 'Your messages are encrypted.';

const PRIVACY_QUESTION = new RegExp([
  // "is this private?", "is our chat confidential", "is what I say secure"
  String.raw`\bis (?:this|it|that|everything|what i (?:say|write|tell you|share)|our (?:chat|conversation)|this (?:chat|conversation|app))\s+(?:really\s+|actually\s+|all\s+|completely\s+)?(?:private|confidential|secure|encrypted|anonymous)\b`,
  // "who can see my messages", "can anyone read this", "does the team look at our chats"
  String.raw`\b(?:who|anyone|anybody|someone|somebody|people|humans?|a (?:real )?person|staff|the team|your team|employees)\b[^.?!\n]{0,30}\b(?:see|sees|read|reads|look at|looks at|access|listen to|monitor|monitors)\b[^.?!\n]{0,20}\b(?:this|these|my (?:messages|chats?|conversations?|texts|voice notes|words)|our (?:chats?|conversations?)|what i (?:say|write|tell you|send|share)|(?:the )?(?:messages|chats|conversations))\b`,
  // "are my messages private", "will my data be shared"
  String.raw`\b(?:are|will|is) (?:my|our) (?:messages|chats?|conversations?|texts|words|data|information|info)\b[^.?!\n]{0,25}\b(?:private|safe|secure|encrypted|confidential|shared|stored|saved|kept|read|seen)\b`,
  // "do you share what I tell you", "will you sell my data"
  String.raw`\b(?:do|does|will|would|can) (?:you|ai sponsor|anyone|this app|the company)\b[^.?!\n]{0,15}\b(?:share|sell|store|save|keep|record|log)\b[^.?!\n]{0,25}\b(?:(?:my|our) (?:messages|chats?|conversations?|data|information|info|texts|words|secrets)|what i (?:say|write|tell you|share))\b`,
  // "is it safe to tell you this", "can this stay between us?"
  String.raw`\bis it safe to (?:tell|talk to|share with|open up to) you\b`,
  String.raw`\b(?:stay|stays|staying|keep|keeps|kept|just|only|remain|remains)\s+between (?:us|you and me|the two of us)\b`,
  // "what's your privacy policy", "do you use encryption"
  String.raw`\b(?:your|the|about|what'?s the) privacy\b|\bprivacy policy\b|\bencrypt(?:ed|ion)?\b`,
].join('|'), 'i');

function asksAboutPrivacy(message) {
  return PRIVACY_QUESTION.test(String(message || ''));
}

/* The reply, starting with ENCRYPTED_LINE unless it already says so. */
function withEncryptedLine(reply) {
  const text = String(reply || '').trim();
  if (/\bencrypt/i.test(text)) return text;
  return text ? `${ENCRYPTED_LINE}\n\n${text}` : ENCRYPTED_LINE;
}

module.exports = { ENCRYPTED_LINE, PRIVACY_QUESTION, asksAboutPrivacy, withEncryptedLine };
