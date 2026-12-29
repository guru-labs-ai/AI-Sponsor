/* ─── WhatsApp (Twilio) Two-Way Text + Audio Module ────────────────────────
   
   ARCHITECTURE (per Matt's Phase 3 spec):
   User → WhatsApp → Twilio → AI Sponsor (this file) → Claude → AI Sponsor → Twilio → User

   WHAT THIS MODULE DOES:
   1. Receives inbound Twilio webhook (POST from Twilio when user sends a message)
   2. Validates the request is genuinely from Twilio (security — not optional)
   3. If text     → sends directly to Claude
   4. If audio    → downloads the OGG voice note → Whisper transcribes it → Claude
   5. Gets Claude's reply (same getSponsorReply() function as web chat — identical AI behavior)
   6. If original was text  → sends a text reply back via Twilio
   7. If original was audio → sends ONLY a synthesized audio reply via Twilio TTS, matching the medium the person used
   8. Returns TwiML response to Twilio (required — Twilio expects XML, not JSON)

   REAL TWILIO PAYLOAD FIELDS (from official docs — no guessing):
   - req.body.From        → sender's WhatsApp number e.g. "whatsapp:+923001234567"
   - req.body.To          → your Twilio number e.g. "whatsapp:+13075551234"
   - req.body.Body        → text message content (empty string if audio)
   - req.body.NumMedia    → "1" if voice note/media attached, "0" if text only
   - req.body.MediaUrl0   → URL to the media file (voice note OGG) if NumMedia > 0
   - req.body.MediaContentType0 → mime type e.g. "audio/ogg" for voice notes

   TWILIO RESPONSE FORMAT:
   Twilio expects TwiML XML back, NOT JSON. We use Twilio's SDK to generate it.
   For async processing (Claude takes time), we respond 200 immediately with empty
   TwiML, then send the reply proactively via Twilio REST API separately.
─────────────────────────────────────────────────────────────────────────── */

const twilio = require('twilio');
const OpenAI = require('openai');
const axios = require('axios');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ghl = require('./ghl'); // safe to require unconfigured — throws only when called
const db = require('./db');   // no-ops without DATABASE_URL
const alerts = require('./alerts'); // Slack, for the replies the sponsor cannot act on
const access = require('./access'); // who still has access, off unless ACCESS_ENFORCEMENT=on
const signupCountries = require('./signup-countries'); // not open to new numbers from Africa or Iran (Matt, 28 Nov)

/* Where a settings link points. Same default as server.js, read here because
   the paused notice is the only thing in this file that links anywhere. */
const SITE_URL = process.env.SITE_URL || 'https://getaisponsor.com';
const voices = require('./voices'); // the shared voice allow-list + TTS
const language = require('./language'); // what language a message is in, and what it asks for
const timezones = require('./timezones'); // where they live, when they tell us
const metacloud = require('./metacloud'); // voice notes straight to Meta; inert unless configured
const { maskPhone } = require('./logsafe'); // phone numbers in logs: last four digits only
const followup = require('./followup'); // the sponsor texting first: told who is being answered right now

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

/* What someone gets when their message cannot be answered at all (the model
   call failed, the API account is out of credit, anything thrown below). */
const FALLBACK_REPLY = "Sorry, something went wrong on my end and I couldn't answer. " +
  'Try again in a little while. If you need to talk right now, please reach out to someone you trust.';

/* Did the reply fail because the sponsor could not be reached at all (the
   account out of credit, Anthropic overloaded or down, a timeout)? Only then is
   their message kept for later (hooks.keepUnanswered below). 28 Nov: the credit
   ran out, a member's voice note got only FALLBACK_REPLY and was never saved,
   and the sponsor's next message walked straight past it ("Why didn't you
   answer my previous questions?"). Anything else is left out on purpose: a
   message that itself breaks the reply, once in their history, would break
   every reply after it. */
function sponsorUnreachable(err) {
  if (!err) return false;
  const status = Number(err.status || err.statusCode || 0);
  if (status === 429 || status >= 500) return true;
  return /credit balance|overloaded|rate[_ ]?limit|timed out|timeout|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|connection error/i
    .test(String((err && err.message) || err));
}

/* Twilio client for sending outbound messages (replies).

   CONSTRUCTED ONLY IF THERE ARE CREDENTIALS. twilio(undefined, undefined)
   throws at require time, and after the Cloud API migration this module is
   loaded on a host that deliberately has no Twilio variables left. An unguarded
   constructor here would take the entire server down on boot, web chat included,
   the first time somebody removed a variable they no longer needed. */
const twilioClient = process.env.TWILIO_ACCOUNT_SID
  ? twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN)
  : null;

/* Reaching a Twilio send with no Twilio client means the routing decided this
   message should go out a door that is not there any more. Said plainly rather
   than as "cannot read properties of null", because the fix is a flag, not a
   bug hunt. */
function requireTwilio() {
  if (!twilioClient) {
    throw new Error('Twilio is not configured on this host (META_WA_INBOUND path should have been used)');
  }
  return twilioClient;
}

// Your Wyoming (307) Twilio WhatsApp number — set in .env once purchased
const TWILIO_WHATSAPP_NUMBER = process.env.TWILIO_WHATSAPP_NUMBER; // e.g. "whatsapp:+13071234567"

/* ── Identity key ────────────────────────────────────────────────────────────
   "whatsapp:+4477…" → "wa-+4477…".

   The wa- prefix is NOT cosmetic. The Jul 10 beta-cohort import keyed all 58
   phone-holding members as wa-<E.164> precisely so they'd match themselves the
   first time they message. A bare phone here would strand every one of them as a
   brand-new stranger — no profile, duplicate row — and because getMetrics() joins
   activity_days to users on this key, their chats would land under a key with no
   user row and vanish from the usage numbers entirely. Keep in lockstep with the
   import. */
function waUserId(fromPhone) {
  return 'wa-' + String(fromPhone || '').replace('whatsapp:', '').trim();
}

/* ── Phase 5: capture WhatsApp-origin people ─────────────────────────────────
   The number is OPEN — anyone can message without ever touching the website, so
   for those people this is the only moment they'd ever be recorded anywhere.

   Fire-and-forget by design: a CRM hiccup must never cost someone in recovery
   their reply. Runs once per number per process; a failure clears the guard so
   the next message retries. */
const capturedNumbers = new Set();

async function captureWhatsAppUser(userId, phone) {
  if (capturedNumbers.has(userId)) return;
  capturedNumbers.add(userId);
  try {
    // Already known — an imported beta-cohort member, or an earlier message.
    // Their tags/status are already right; re-stamping would only damage them.
    if (await db.getUser(userId)) return;
    if (!process.env.GHL_API_TOKEN) return;

    const { contactId, isNew } = await ghl.upsertWhatsAppContact({ phone, userId });
    await db.upsertUser({
      userId,
      phone,
      /* Only claim a status when we actually created the contact. If the phone
         already existed, it may be someone who registered on the web — we don't
         know what they are from a WhatsApp message alone, and guessing over a
         paying user is worse than leaving it blank.

         A genuinely new arrival is stamped Beta, which also starts their six
         months (db.js sets beta_expires_at whenever access becomes Beta).
         Mariam's call, 7 Sep 2026. This used to say Unpaid, which was never
         true of anybody: the number is only ever shown on the registration
         success screen, so somebody arriving here was invited. Unpaid meant
         "we do not know", it sat on four real users who had cancelled nothing,
         it kept them out of the beta count, and it left the promised six months
         recorded nowhere for them. */
      access: isNew ? 'Beta' : '',
      ghlContactId: contactId,
    });
    console.log(`[WhatsApp→GHL] captured ${maskPhone(userId)} → contact ${contactId} (newContact=${isNew})`);
  } catch (e) {
    capturedNumbers.delete(userId); // let the next message try again
    console.error('[WhatsApp→GHL] capture failed:', e.message);
  }
}

/* ── Bind a registration to the number it actually messaged from ─────────────
   The prefilled wa.me message carries a one-time code. Twilio tells us the real
   sending number, which no typo can fake, so claiming that code is what turns a
   number somebody typed into a number we know is theirs.

   Copies their registration profile onto the wa- identity and corrects the
   phone on the registration row to the real one. Deliberately does NOT touch an
   existing wa- profile's own fields beyond the merge: saveProfile merges, so
   someone re-linking cannot blank what is already there.

   Silent when there is no code, which is every ordinary message. */
/* Parenthesised, because that is exactly how the prefill writes it and a bare
   six-character token is not distinctive enough: THANKS, SUNDAY and BETTER all
   fit this alphabet. A stray word colliding with somebody else's live code
   would bind a stranger's registration to this phone, which is precisely the
   harm the codes exist to prevent. */
const LINK_CODE_RE = /\(([ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6})\)/;

async function bindLinkCode(text, waUserIdValue, realPhone) {
  if (!text) return;
  const m = LINK_CODE_RE.exec(String(text).toUpperCase());
  if (!m) return;

  const regUserId = await db.claimLinkCode(m[1], realPhone).catch(() => null);
  if (!regUserId) return; // not a real code, already used, or expired

  try {
    const profile = (await db.getProfile(regUserId)) || {};
    const reg = (await db.getUser(regUserId)) || {};
    // Nothing to carry across means something upstream failed to store it, and
    // writing an empty profile over theirs would make it worse, not better.
    if (Object.keys(profile).length) await db.saveProfile(waUserIdValue, profile);
    await db.upsertUser({
      userId: waUserIdValue,
      name: reg.name, email: reg.email, phone: realPhone,
      ghlContactId: reg.ghl_contact_id,
      sponsorName: reg.sponsor_name, sponsorStyle: reg.sponsor_style,
      program: reg.program, stage: reg.stage, access: reg.access,
    });
    // The number they typed may have been wrong; this one is not.
    await db.upsertUser({ userId: regUserId, phone: realPhone });
    db.recordEvent(regUserId, 'phone_verified',
      { phone: realPhone, boundTo: waUserIdValue }, 'whatsapp-link-code').catch(() => {});
    console.log(`[WhatsApp] link code claimed: ${maskPhone(regUserId)} verified as ${maskPhone(realPhone)}`);
  } catch (e) {
    console.error('[WhatsApp] link code binding failed:', e.message);
  }
}

/* ── Security: Validate the request is genuinely from Twilio ─────────────────
   Twilio signs every webhook with X-Twilio-Signature using your Auth Token.
   Without this, anyone who discovers your webhook URL could spam it.
   IMPORTANT: needs the raw URL your Render service receives — must match
   exactly what Twilio used, including https:// and the /api/whatsapp/webhook path. */
function validateTwilioSignature(req) {
  // Skip validation in local dev/test to avoid ngrok URL mismatches
  if (process.env.NODE_ENV !== 'production') return true;

  const signature = req.headers['x-twilio-signature'];
  const url = `${process.env.RENDER_EXTERNAL_URL}/api/whatsapp/webhook`;
  
  return twilio.validateRequest(
    process.env.TWILIO_AUTH_TOKEN,
    signature,
    url,
    req.body
  );
}

/* ── Download incoming voice note from Twilio's media URL ────────────────────
   Twilio requires HTTP Basic Auth (Account SID + Auth Token) to download media.
   Voice notes from WhatsApp arrive as audio/ogg files.

   ⛔ THE RETRY IS THE POINT OF THIS FUNCTION, not a nicety. Twilio posts the
   webhook and makes the media fetchable as two separate events, and they are
   not ordered. Aug 18 19:46:46: somebody sent a voice note, this returned 404
   in the same second the message arrived, the whole handler threw, and she got
   "I'm having a moment" instead of a reply. The media was fine. Fetching the
   exact same URL afterwards returns 200 and 16676 bytes of audio. We asked too
   early, once, and gave up.

   That is the worst failure this product has. Someone reached out with their
   voice and was told the machine was struggling. Two voice notes from the same
   person earlier the same hour went through, which is what a race looks like:
   it works until it doesn't, so it never gets found by testing.

   Retries only on 404 and on 5xx/network, never on 401 or 403. A credentials
   problem is not going to fix itself in 400ms and hammering it is how you get
   an account flagged. Six seconds of budget in total, spent while the typing
   indicator is already showing, so the person sees someone composing rather
   than silence. */
const MEDIA_RETRY_DELAYS = [400, 800, 1600, 3200];

function worthRetrying(err) {
  const status = err && err.response && err.response.status;
  if (status === undefined) return true;      // network blip, no response at all
  if (status === 404) return true;            // the race: media not published yet
  return status >= 500;                        // Twilio having a bad minute
}

async function downloadAudio(mediaUrl) {
  let lastErr;
  for (let attempt = 0; attempt <= MEDIA_RETRY_DELAYS.length; attempt++) {
    try {
      const response = await axios.get(mediaUrl, {
        responseType: 'arraybuffer',
        auth: {
          username: process.env.TWILIO_ACCOUNT_SID,
          password: process.env.TWILIO_AUTH_TOKEN,
        },
      });

      if (attempt > 0) console.log(`[WhatsApp] media downloaded on attempt ${attempt + 1}`);

      // Save as .ogg — that's what WhatsApp voice notes are
      const tmpPath = path.join(os.tmpdir(), `wa-incoming-${Date.now()}.ogg`);
      fs.writeFileSync(tmpPath, response.data);
      return tmpPath;
    } catch (err) {
      lastErr = err;
      const delay = MEDIA_RETRY_DELAYS[attempt];
      if (delay === undefined || !worthRetrying(err)) break;
      const status = (err.response && err.response.status) || 'no response';
      console.warn(`[WhatsApp] media not ready (${status}), retrying in ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

/* ── Speech-to-text via OpenAI Whisper ───────────────────────────────────────
   Whisper handles .ogg/opus natively (WhatsApp's voice note format).
   Returns the transcribed text string. */
/* `lang` is the language this person has (language.languageOf), English
   unless they chose another. Left to guess, Whisper picks a language from the
   first second of audio, and on a short clip it guesses wrong and writes the
   words down in that language: on Oct 14 Mariam's two-second English "can you
   send me a voice message" came back as Malay. Telling it which language to
   expect is the fix, and it matches the rule that a language only changes
   when they ask (see language.decideLanguage). */
async function transcribeAudio(filePath, lang) {
  const transcription = await openai.audio.transcriptions.create({
    file: fs.createReadStream(filePath),
    model: 'whisper-1',
    ...(lang ? { language: lang } : {}),
  });

  fs.unlink(filePath, () => {}); // clean up temp file
  return transcription.text;
}

/* ── Text-to-speech via OpenAI TTS ──────────────────────────────────────────
   Converts Claude's text reply into an MP3 voice note to send back, in the voice
   this person picked for their sponsor at registration.

   This used to be hardcoded to one voice for everybody, which meant you could
   name your sponsor and then hear a voice with no relation to that name. The
   voice now comes from their profile; voices.js falls back to the default for
   anyone who never picked one. */
async function synthesizeSpeech(text, voice) {
  const buffer = await voices.synthesize(text, voice);
  // .ogg, not .mp3. WhatsApp only draws the voice-note bubble for OGG/Opus;
  // an MP3 lands as a generic audio attachment, which is half of why these
  // sounded like recordings rather than messages.
  const tmpPath = path.join(os.tmpdir(), `wa-reply-${Date.now()}.${voices.FILE_EXT}`);
  fs.writeFileSync(tmpPath, buffer);
  return tmpPath;
}

/* ── Did they ask, in words, to be sent a voice note? ────────────────────────
   The rule everywhere else in this file is voice in, voice back. That rule on
   its own left no way to simply ask: a text saying "send me an audio message
   again" went down the text pipe like any other, and the sponsor answered that
   it could not send voice notes. True of the routing, and completely wrong as
   an answer, because it can.

   Deliberately narrow, for the same reason the first voice note is: an
   unexpected voice note is worse than a missing one. This matches a request
   aimed at the sponsor and nothing else. Someone reporting "I just sent you a
   voice note", or asking it to stop, has to fall through to text.

   Read off the incoming message before the model ever sees it, because this
   decides which pipe the reply goes down, not what the reply says. */
/* "vo[iuv]{0,2}[cs]e?" is voice plus the typos people actually send: Mariam,
   Oct 14, "But can you send me vouce message" went down the text pipe. It
   matches voice, vouce, voise, voic, voce, voivce, and not "vote" or "vocal":
   the letter after the vowels has to be c or s, and a note/message must follow. */
const VOICE_REQUEST = new RegExp([
  // "send me a voice note", "record an audio message", "reply with a voice memo"
  /(?:send|record|leave|reply|respond|answer|give|do)\b[^.!?]{0,30}\b(?:vo[iuv]{0,2}[cs]e?|audio)\s?(?:note|message|msg|memo|clip|reply)/,
  // "say that out loud", "read it out loud"
  /(?:say|read|tell|repeat)\b[^.!?]{0,30}\bout loud\b/,
  // "let me hear your voice", "can I hear you say it"
  /\b(?:hear|listen to)\b[^.!?]{0,20}\b(?:your voice|you speak|you say)/,
  /\bspeak to me\b/,
  // the whole message is just "voice note please" / "audio message again"
  /^\s*(?:a\s+)?(?:vo[iuv]{0,2}[cs]e?|audio)\s?(?:note|message|msg|memo)\s*(?:please|pls|again)?\s*[?.!]*\s*$/,
].map((r) => r.source).join('|'), 'i');

/* Things that look like a request to a regex but are the opposite: someone
   telling us they sent one, or asking us to stop. Kept tight on purpose, so it
   does not swallow a real request phrased around a negative ("I don't want to
   type, send me a voice note"). */
const NOT_A_VOICE_REQUEST =
  /\b(?:i (?:just )?sent|i'?ve sent|already sent|stop sending|no more|don'?t send|do not send|can'?t (?:hear|listen|play))\b/i;

function asksForVoice(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (NOT_A_VOICE_REQUEST.test(text)) return false;
  return VOICE_REQUEST.test(text);
}

/* ── "Just text me" ──────────────────────────────────────────────────────────
   Mariam's brother told his sponsor he would rather only get text. It said it
   would remember. Then he sent a voice note, as people do when talking is
   easier than typing, and got a voice note back, because "voice in, voice back"
   is decided here in code and nothing was ever written down.

   That is a worse failure than an unwanted voice note. Somebody asked for one
   thing, was told yes, and the product did the other, which teaches them that
   what they say to their sponsor does not stick. On a product whose whole claim
   is that it remembers you, that is the claim breaking.

   ⭐ IN CODE, NOT THE PROMPT, for the same reason textOnlyReason is: the model
   can say it will remember all day, and the medium is not its decision to make.
   Stored on the profile so it survives a restart, and reversible in one
   sentence, because somebody who wants to hear their sponsor again should get
   it by asking, not by finding a settings page. */
const TEXT_ONLY_REQUEST = new RegExp([
  // "no voice notes", "stop sending voice messages", "don't send me audio"
  /\b(?:no|stop|don'?t|do not|quit)\b[^.!?]{0,24}\b(?:voice|audio)\s?(?:note|message|memo|clip|reply|replies|notes|messages)?\b/,
  // "text only", "in writing please", "typed only"
  /\b(?:text|written|writing|typed)\b[^.!?]{0,12}\b(?:only|please)\b/,
  // "just text me", "just send me a text"
  /\bjust\s(?:send\s)?(?:me\s)?(?:a\s)?text\b/,
  /\bprefer\b[^.!?]{0,20}\b(?:text|writing|written|reading)\b/,
  /\brather\b[^.!?]{0,20}\b(?:text|read|reading|writing|written)\b/,
  // "I can't listen to voice notes right now"
  /\bcan'?t\b[^.!?]{0,20}\b(?:hear|listen|play)\b/,
].map((r) => r.source).join('|'), 'i');

function asksForTextOnly(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  // An explicit request for voice always wins, whatever else is in the message.
  if (asksForVoice(text)) return false;
  return TEXT_ONLY_REQUEST.test(text);
}

/* ── Worth a heart, not words ────────────────────────────────────────────────
   Mariam, Aug 25: react when somebody says they are improving, had a better
   day, or similar. Not to everything.

   WHY IT IS IN CODE AND NOT THE PROMPT. Same reasoning as textOnlyReason
   below. A heart on the wrong message is not a missing feature, it is a person
   telling their sponsor they are struggling and getting an emoji back. That
   has to be a guarantee, and only the routing layer can guarantee anything.

   DELIBERATELY NARROW, and it errs toward silence. A false negative costs a
   small warmth nobody knew to expect. A false positive costs somebody the
   feeling of being handled by a machine at the exact moment they opened up.

   The reaction goes on THEIR message and never replaces the reply. It is sent
   alongside it, fire and forget. */
const PROGRESS = new RegExp([
  // "I had a better day", "today was good", "feeling better"
  /\b(?:better|good|great|decent|solid|calmer|clearer|lighter)\s+(?:day|week|morning|night)\b/,
  /\bfeel(?:ing)?\s+(?:better|good|great|stronger|proud|hopeful|okay|ok)\b/,
  /\b(?:today|tonight|yesterday|this week|this morning|the day)\s+(?:was|is|has been|feels?|felt|went)\s+(?:better|good|great|okay|ok|alright|fine|easier|well)\b/,
  /\b(?:today|tonight|this week)\s+i\s+(?:feel|felt|am|was)\s+(?:better|good|great|ok|okay|stronger|calm\w*)\b/,
  // "no cravings today", "zero urges" — negation handled below before the veto
  /\bno\s+(?:cravings?|urges?|desire)\b/,
  /* "3 days sober", "one week clean", "30 days". Spelled-out numbers matter
     more than they look: people write milestones in words far more often than
     digits, and "one week sober today" is exactly the message this feature
     exists for. */
  /\b(?:\d+|a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirty|sixty|ninety)\s*(?:day|days|week|weeks|month|months|year|years)\s+(?:sober|clean|free|without|in)\b/,
  // "I didn't drink", "I stayed clean", "I made it through"
  /\bi\s+(?:did\s?n[o']?t|didnt|haven'?t|have\s+not)\s+(?:drink|drank|use|used|relapse|slip)\b/,
  /\bi\s+(?:stayed|kept|remained)\s+(?:sober|clean|strong)\b/,
  /\bi\s+made\s+it\s+(?:through|to)\b/,
  // "I went to a meeting", "went to my first meeting"
  /\bi\s+(?:went|got|made it)\s+to\s+(?:a|my|the)\b[^.!?]{0,20}\bmeeting\b/,
  // "I'm doing better", "things are improving"
  /\b(?:i'?m|i am|things are|it'?s)\s+(?:doing\s+)?(?:better|improving|getting better|looking up)\b/,
  /\bproud of myself\b/,
].map((r) => r.source).join('|'), 'i');

/* Anything here vetoes it, however positive the rest of the message sounds.
   "I had a better day but I still want to drink" is not a message to put a
   heart on. Mixed messages are the common shape of someone testing whether it
   is safe to say the hard part, so the veto is deliberately broad. */
const NOT_A_CELEBRATION = new RegExp([
  /\b(?:but|although|though|however|except)\b/,          // the pivot word
  /\b(?:relapse[d]?|slip(?:ped)?|drank|used again|struggl\w*|craving|urge)\b/,
  /\b(?:want to|feel like|thinking about)\s+(?:drink|using|use)\b/,
  /\b(?:hard|difficult|rough|bad|awful|terrible|worst|hopeless|scared|afraid|anxious|depressed|alone|lonely)\b/,
  /* Written loosely on purpose. "ending it" got past an earlier version that
     only matched "end it", and that particular miss puts a heart on somebody
     describing suicidal thoughts. Every variant that costs a false positive on
     a cheerful message is worth it against that. */
  /\b(?:kill|hurt|end(?:ing)?\s+it|die|dying|dead|suicid\w*|self.?harm|harm)\b/,
  /\b(?:don'?t|do not|didn'?t)\s+want\s+to\s+(?:be here|live|wake up|go on)\b/,
  /\bgive\s+up\b/,
  /\?\s*$/,                                              // a question wants an answer, not a heart
].map((r) => r.source).join('|'), 'i');

/* ⚠️ THE VETO CANNOT READ NEGATION, AND THAT SILENCED THE BEST MESSAGES.
   "today I didn't relapse" contains the word "relapse", so an earlier version
   refused to react to it. Same for "I didn't drink" and "no cravings today",
   which are precisely the things somebody is proud of and precisely why this
   feature exists.

   So negated risk words are neutralised before the veto runs, and only for the
   veto. The un-negated forms still trip it: "I want to drink" is untouched
   here, and "I didn't drink but I nearly did" still dies on the pivot word.
   This is not the veto getting softer, it is the veto reading the sentence
   the way a person would. */
const NEGATED_RISK = new RegExp(
  String.raw`\b(?:did\s?n[o']?t|didnt|have\s?n[o']?t|havent|has\s?n[o']?t|hasnt|never|no|zero|without)\s+` +
  String.raw`(?:any\s+)?(?:drink|drank|drinking|use[d]?|using|relapse[d]?|slip(?:ped)?|craving?s?|urges?)\b`,
  'gi'
);

function deservesReaction(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (!PROGRESS.test(text)) return false;
  // Only the veto sees the neutralised copy. PROGRESS reads the real message.
  const forVeto = text.replace(NEGATED_RISK, ' stayed well ');
  return !NOT_A_CELEBRATION.test(forVeto);
}

/* ── Which emoji ─────────────────────────────────────────────────────────────
   Matt, Aug 25: "give different emoji responses to some (only some) of the
   messages to simulate a real conversation".

   The same heart every time is what makes an automation obvious. A person
   reacts differently to "one week sober" than to "today was alright", and the
   difference is most of what makes it read as somebody paying attention.

   Deliberately a small set. Four warm, unambiguous emoji, chosen by what the
   message actually said. Nothing clever, nothing that could land as flippant
   on a recovery product: no thumbs up, no fire, no party poppers on somebody's
   fourth day sober. */
const REACTION_FOR = [
  // A counted milestone. The biggest thing anyone reports.
  [/\b(?:\d+|a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirty|sixty|ninety)\s*(?:day|days|week|weeks|month|months|year|years)\s+(?:sober|clean|free|without|in)\b/i, '\u{1F64C}'],
  // Showing up: a meeting, getting through a day, not drinking.
  [/\bmeeting\b/i, '\u{1F44F}'],
  [/\b(?:made it|stayed|did\s?n[o']?t|didnt|have\s?n[o']?t|havent)\b/i, '\u{1F4AA}'],
];

function reactionEmoji(text) {
  for (const [re, emoji] of REACTION_FOR) if (re.test(text)) return emoji;
  return null;   // null = metacloud's default heart
}

/* ── Not two in a row ────────────────────────────────────────────────────────
   "Only some", again. A reaction is worth something because it is not
   automatic; react to every qualifying message and within a week it is
   wallpaper. Same reasoning, and the same shape, as the not-twice-in-a-row rule
   the unprompted voice notes already use. */
const lastReacted = new Map();

function reactionHeldBack(userId) {
  return lastReacted.get(userId) === true;
}
function noteReaction(userId, reacted) {
  lastReacted.set(userId, reacted);
}

/* ── What can never be said out loud ─────────────────────────────────────────
   The crisis protocol hands out 988, 741741 and 1-800-662-4357. Somebody in
   crisis cannot dial a number they heard. They cannot tap it, screenshot it,
   or scroll back for it while panicking, and a voice note is the one format
   you cannot copy anything out of. The same goes for the settings link, which
   is the only route to renaming, starting over, or deleting an account.

   So this overrules everything: the sponsor's own choice to speak, and a
   direct request for a voice note. If a reply carries something a person needs
   to act on, it goes as text, whatever anyone wanted.

   Deliberately in code rather than in the prompt. A prompt instruction is a
   preference the model weighs against everything else it has been told, and
   this morning's bug was the whole lesson in what that is worth. This has to
   be a guarantee, and only the routing layer can guarantee anything.

   Errs toward text throughout. A false positive costs a voice note nobody
   noticed was missing. A false negative costs somebody a crisis number they
   cannot use. */
const CRISIS_RESOURCE = new RegExp([
  /* The US lines the prompt hands out, and "helpline" / "crisis line". */
  String.raw`\b(?:988|741741|1[\s.-]?800[\s.-]?662[\s.-]?4357|crisis (?:text )?line|crisis lifeline|samhsa|helpline)\b`,
  /* Every other language the sponsor speaks (language.js), because outside
     the US the prompt sends people to their own national line and the reply is
     in their language. Names of lines and the words for one, plus the numbers
     of the best-known national lines. Deliberately broad: a false match only
     costs an emoji or a voice note, a miss costs somebody a number they can
     tap. No \b after a word ending in a non-English letter, because \b does
     not see those as letters. */
  String.raw`\b(?:samaritans|116[\s.-]?123|lifeline|13[\s.-]?11[\s.-]?14|kids help phone|talk suicide)\b`,
  String.raw`\bl[ií]nea (?:de la vida|de crisis|de ayuda|de prevenci[oó]n)|prevenci[oó]n del suicidio|tel[eé]fono de la esperanza|\b024\b|\b800[\s.-]?911[\s.-]?2000\b`,
  String.raw`\bcvv\b|centro de valoriza[cç][aã]o da vida|\b188\b|sos voz amiga|\blinha de (?:apoio|crise|preven[cç][aã]o)|preven[cç][aã]o do suic[ií]dio`,
  String.raw`\b3114\b|sos amiti[eé]|ligne d'[eé]coute|pr[eé]vention du suicide|num[eé]ro national de pr[eé]vention`,
  String.raw`telefonseelsorge|\b0800[\s.-]?111[\s.-]?0[\s.-]?11[12]\b|krisentelefon|krisendienst|suizidpr[aä]vention`,
  String.raw`telefono amico|prevenzione del suicidio|linea di ascolto`,
  String.raw`телефон доверия|горячая линия|кризисн|профилактик[аи] суицид`,
  String.raw`intihar [öo]nleme|kriz hatt[ıi]|yard[ıi]m hatt[ıi]|psikolojik destek hatt[ıi]`,
  String.raw`خط المساعدة|خط الأزمات|الخط الساخن|منع الانتحار|خط الدعم النفسي`,
  String.raw`हेल्पलाइन|tele[\s-]?manas|\b14416\b|\bicall\b|आत्महत्या रोकथाम|হেল্পলাইন|কান পেতে রই|kaan pete roi|আত্মহত্যা প্রতিরোধ`,
  String.raw`热线|熱線|心理援助|危机干预|危機干預|自杀预防|自殺預防|生命线|生命線|\b12356\b|\b400[\s-]?161[\s-]?9995\b`,
  String.raw`いのちの電話|よりそいホットライン|こころの健康相談|ホットライン|相談窓口|\b0120[\s-]?783[\s-]?556\b|\b0570[\s-]?064[\s-]?556\b`,
  String.raw`자살\s?예방|상담전화|생명의\s?전화|정신건강위기상담|\b109\b|\b1577[\s-]?0199\b|\b1393\b`,
  String.raw`layanan konseling|hotline kesehatan jiwa|pencegahan bunuh diri|\b119 ext|đường dây nóng|tổng đài tư vấn|phòng chống tự tử|tư vấn tâm lý`,
].join('|'), 'i');
const HAS_LINK = /https?:\/\/|\bwww\.|\b[a-z0-9-]{2,}\.(?:com|org|net|io|app|health|co)\b/i;
const HAS_PHONE = /\+?\d[\d\s().-]{7,}\d/;

function textOnlyReason(text) {
  if (typeof text !== 'string') return null;
  if (CRISIS_RESOURCE.test(text)) return 'crisis resources must stay tappable';
  if (HAS_LINK.test(text)) return 'contains a link';
  if (HAS_PHONE.test(text)) return 'contains a number to dial';
  return null;
}

/* ── Not twice in a row ──────────────────────────────────────────────────────
   An unprompted voice note is worth something because it is unusual. Two in a
   row and it is just the new default, which is the thing the prompt spends a
   whole section warning against.

   RAM only, and deliberately so. Losing it on deploy makes the next reply text
   rather than voice, which is the harmless direction to fail in, and it is not
   worth a database round trip to save one voice note. Only unprompted sends
   count: if they keep sending voice notes, they keep getting them back. */
const lastReplyWasUnpromptedVoice = new Map();

/* ── The spoken hello ────────────────────────────────────────────────────────
   Sent once, alongside the first text reply, so someone hears the sponsor they
   built in the voice they chose.

   Deliberately NOT the text reply read aloud. That message has just landed in
   their chat and hearing the same words again is noise. This is its own short
   greeting, and short matters: it is quick to listen to, quick to generate, and
   cheap. Falls back gracefully when the profile is thin, because plenty of
   people reach this number without ever registering. */
async function sendFirstVoiceNote(fromPhone, profile, expressApp) {
  const sponsorName = (profile && profile.sponsorName) || '';
  const theirName = String((profile && profile.name) || '').trim().split(/\s+/)[0];

  /* Written to be spoken, not read. The tags are xAI's inline direction: a
     breath before the reassurance and a softer, slower close, so this lands as
     somebody talking rather than a paragraph being narrated. */
  const hello =
    (theirName ? `Hi ${theirName}. ` : 'Hi. ') +
    (sponsorName ? `It's ${sponsorName}. ` : '') +
    "[breath] It's really good to hear from you. " +
    "<soft>I'm here whenever you need me, day or night. [pause] Take your time.</soft>";

  const audioPath = await synthesizeSpeech(hello, profile && profile.sponsorVoice);
  await sendAudioReply(fromPhone, audioPath, expressApp);
}

/* ── Upload audio to a publicly accessible URL ───────────────────────────────
   Twilio needs a public URL to fetch the audio file from when sending media.
   We upload to Twilio's own media storage via the Messages API mediaUrl param —
   for now we host the file temporarily via a data URL trick.
   
   SIMPLER APPROACH for MVP: send text reply only, and send audio as a follow-up
   using a publicly hosted URL. Since we're on Render, we can serve the file
   from a temp route. See sendAudioReply() below. */

/* ── Send text reply via Twilio REST API ─────────────────────────────────────
   We use proactive outbound messaging (REST API) instead of TwiML reply
   because Claude takes 1-3 seconds to respond — longer than ideal for a
   synchronous TwiML response. This way we:
   1. Return empty TwiML to Twilio immediately (fast 200 OK)
   2. Process Claude's reply in the background
   3. Send reply proactively via REST API
   This prevents Twilio timeout errors on slow Claude responses. */
/* WhatsApp caps a message at 1600 characters and Twilio rejects the whole thing
   for going over, which is how a beta user got "I'm having a moment" twice
   instead of his answer: the sponsor wrote something long, Twilio refused it,
   and the entire reply was lost.

   So long replies are split and sent in order, which is what a person does
   anyway when they have a lot to say. 1500 leaves room, because the limit
   counts the concatenated body and I would rather not find the exact edge with
   somebody's 3am message.

   Split on a paragraph break where there is one, then a sentence end, then a
   space, so the break lands somewhere a human would have paused rather than
   mid-word. */
const WA_CHAR_LIMIT = 1500;

function splitForWhatsApp(text) {
  const clean = String(text || '').trim();
  if (clean.length <= WA_CHAR_LIMIT) return [clean];

  const parts = [];
  let rest = clean;
  while (rest.length > WA_CHAR_LIMIT) {
    const window = rest.slice(0, WA_CHAR_LIMIT);
    let cut = window.lastIndexOf('\n\n');
    if (cut < WA_CHAR_LIMIT * 0.4) cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('\n'));
    if (cut < WA_CHAR_LIMIT * 0.4) cut = window.lastIndexOf(' ');
    if (cut <= 0) cut = WA_CHAR_LIMIT - 1; // no break to find, e.g. one long unbroken string
    parts.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) parts.push(rest);
  return parts.filter(Boolean);
}

/* ── When to quote the message being answered ────────────────────────────────
   Matt, Aug 25: "a few occasional ones of these too, since this is what would
   happen in a normal convo".

   ⚠️ REWRITTEN AFTER TESTING IT. The first version quoted every voice note and
   anything after a four-hour gap, and Mariam was right that it reads as a
   machine: "it does contextual replies on all my messages, it should only do
   sometimes and if I send double message or something. On one it doesn't make
   sense, would only make sense if it would reply with an emoji."

   That is exactly the right instinct, and it is what people actually do. You
   quote when there is something to disambiguate. If somebody sends one message
   and you answer it, quoting it is absurd, the reply is already directly
   underneath. If they fire off three and you answer the second, you quote.

   So the only trigger is a BURST: their previous message arrived moments ago,
   which means several are stacked up and the reply needs to say which one it
   is answering. A single message gets a plain reply, and a warm one gets a
   reaction instead, which is the thing that does make sense on its own.

   Depends on getLastMessageAt reading role='user' only. Before that fix the
   "last message" was usually the sponsor's own reply, so this could never have
   detected a burst. */
/* ── Whether to quote ────────────────────────────────────────────────────────
   Mariam: "humans sometimes quote reply one message, and on another just reply
   with a message, it's random, or they don't quote at all."

   That is the part no rule captures. Every version of this I wrote was
   deterministic, so it either quoted everything or quoted every burst, and for
   somebody who double-messages often those are the same thing. People are not
   consistent about it and there is no reason behind which times they do.

   So: a burst is the only situation where quoting makes sense at all, because
   there is genuinely something to point at, and within that it is a coin
   flip. A single message never quotes. Mariam again, on an earlier version:
   "on one it doesn't make sense, would only make sense if it would reply with
   an emoji", which is what the reaction is for.

   `roll` is injectable so the behaviour can be tested without the test being
   at the mercy of a random number. */
const QUOTE_CHANCE = parseFloat(process.env.WA_QUOTE_CHANCE || '0.5');

function shouldQuote({ messageCount }, roll = Math.random()) {
  if (!(messageCount > 1)) return false;
  return roll < QUOTE_CHANCE;
}

/* ── Letting them finish ─────────────────────────────────────────────────────
   Mariam, testing it: "it's a bit too fast, before I send a second message it
   sends a reply already. A human maybe would wait for me to finish?"

   She is right, and it is the difference between a bot and somebody listening.
   People send a thought in three messages. Answering the first one before the
   second arrives is not fast, it is interrupting, and it also meant the burst
   case could never happen: there was never more than one message outstanding.

   So an arriving message no longer triggers a reply. It joins a small buffer
   and starts a clock. Anything else they send resets it. When they have been
   quiet for a moment, the sponsor answers all of it at once, the way a person
   reads three messages and writes one reply.

   The read receipt and typing indicator still fire the instant a message
   lands, so the pause reads as somebody reading rather than nothing happening.

   ⚠️ Deliberately in memory and deliberately short. This backend sleeps, so
   anything buffered is lost if the instance dies, and the cost of that is
   somebody's message going unanswered. Seconds of exposure is an acceptable
   price for not interrupting; minutes would not be. */
/* 15 seconds, and that number came from watching a real conversation rather
   than from taste. Mariam sent a second message 10.2 seconds after the first;
   the window was 8, so it had already answered the first one two seconds
   before she finished her thought. Composing a follow-up runs longer than it
   feels like it does.

   The pause is not dead air: the read receipt and typing indicator fire the
   moment the message lands, so what they see is somebody reading and writing,
   which is what is actually happening. */
const SETTLE_MS = parseInt(process.env.WA_SETTLE_MS || '15000', 10);
/* However long they keep typing, they get an answer within this. Otherwise one
   person writing continuously is never replied to at all. */
const SETTLE_MAX_MS = parseInt(process.env.WA_SETTLE_MAX_MS || '30000', 10);

const settling = new Map();

/* Resolves to the combined message when this call is the one that should
   answer, or null when a newer message arrived and will answer instead. */
async function waitForThemToFinish(userId, { text, wamid, isAudio }) {
  const s = settling.get(userId) || { texts: [], seq: 0, anyAudio: false, firstAt: Date.now() };
  s.texts.push(text);
  s.lastWamid = wamid || s.lastWamid;
  s.anyAudio = s.anyAudio || !!isAudio;
  s.seq += 1;
  settling.set(userId, s);

  const mine = s.seq;
  const elapsed = Date.now() - s.firstAt;
  const wait = Math.max(0, Math.min(SETTLE_MS, SETTLE_MAX_MS - elapsed));
  await new Promise((r) => setTimeout(r, wait));

  const now = settling.get(userId);
  if (!now || now.seq !== mine) return null;   // they carried on; that call answers
  settling.delete(userId);
  return {
    text: now.texts.join('\n'),
    messageCount: now.texts.length,
    wamid: now.lastWamid,
    anyAudio: now.anyAudio,
  };
}

async function sendTextReply(toPhone, text, replyTo = null) {
  // Twilio rejects an empty body, and there is nothing to say anyway.
  const parts = splitForWhatsApp(text).filter((p) => p.length);
  if (!parts.length) {
    console.warn('[WhatsApp] nothing to send — empty reply');
    return null;
  }
  if (parts.length > 1) {
    console.log(`[WhatsApp] reply is ${String(text).length} chars — sending as ${parts.length} messages`);
  }
  let last;
  for (const body of parts) {
    // Sequentially, so they arrive in the order they were written.

    /* Once the number is registered to our own Meta app, Twilio cannot send on
       it at all, so this is not a preference between two working routes: it is
       the only one left. META_WA_INBOUND is the flag for "the number has moved",
       which is why text switches on it rather than on metacloud.enabled. A
       token being present is not the same as the number being ours.

       ⚠️ AND IT IS DELIBERATELY NOT THE SAME FLAG THAT MOUNTS THE INBOUND
       WEBHOOK. The routes have to be mountable days early so Meta's dashboard
       can verify the callback URL, and if that same switch also moved replies
       to Meta, verifying the webhook would mean breaking every text reply on a
       live product first. Listening and speaking are separate switches.

       No fallback to Twilio here, deliberately. After the migration a Twilio
       send does not fail loudly, it fails as an error on a number Twilio no
       longer owns, and dressing that up as a retry would just delay the real
       error and confuse whoever reads the log. */
    if (metacloud.outbound) {
      /* Only the FIRST part quotes. A long reply is split into several
         messages, and quoting the same message three times running looks like
         a stuck machine rather than someone with a lot to say. */
      last = await metacloud.sendText(toPhone, body, parts.indexOf(body) === 0 ? replyTo : null);
      continue;
    }

    last = await requireTwilio().messages.create({
      from: TWILIO_WHATSAPP_NUMBER,
      to: toPhone, // already has "whatsapp:" prefix from Twilio's incoming payload
      body,
    });
  }
  return last;
}

/* ── Send audio reply via Twilio REST API ────────────────────────────────────
   Twilio needs a public URL to fetch the audio from. We serve it from our own
   Express server at /media/:filename, Twilio fetches it, WhatsApp delivers it.

   The file used to be deleted the moment it had been served once. That is a
   race: Twilio does not necessarily fetch a URL exactly once, and sendFile's
   callback fires on a mid-stream error as well as on success, so a retry could
   arrive to find nothing there and report 63019, "media failed to download".
   Cleanup is now left entirely to the timer below. A few audio files living in
   the container's temp directory for five minutes costs nothing; a voice note
   that never arrives costs somebody their reply. */
async function sendAudioReply(toPhone, audioFilePath, expressApp, replyTo = null) {
  const filename = path.basename(audioFilePath);

  /* No route is registered here on purpose. server.js mounts /media/:filename
     at boot, which therefore matches before anything added later, so a
     per-file route registered now would never be reached. One used to be, and
     it quietly did nothing while looking like the thing serving the audio.
     server.js owns serving; this function owns making the file and sending the
     message. */

  // Cleanup, five minutes after the message goes out. Deliberately not "delete
  // once served": Twilio does not promise to fetch a URL exactly once, and a
  // retry finding nothing there is 63019 all over again.
  setTimeout(() => fs.unlink(audioFilePath, () => {}), 5 * 60 * 1000);

  /* Meta first, when it is configured, because it is the only route that can
     produce an actual WhatsApp voice note. Twilio has no way to set `voice:
     true`, so everything sent through it arrives as an audio file: a flat seek
     line instead of a waveform, which is the one thing Matt says is still off
     about the product.

     Everything below stays as the fallback rather than being replaced. If Meta
     is not configured, or the token expires, or the call fails for any reason
     at all, the voice note still goes out the way it does today. The failure
     mode of this block is "no change", which is the only acceptable one on a
     path where the alternative is somebody hearing nothing back.

     Note what is NOT needed here: no public URL, no reachability probe, no
     waiting for Twilio to come and fetch the file. Meta takes the bytes
     directly. */
  /* ⚠️ `outbound`, NOT `enabled`. `enabled` only means the credentials exist,
     and they have to exist well before the number moves: the inbound routes
     cannot mount without them, and the webhook has to be verifiable days early.
     While the number is still Twilio's, Meta refuses every send, so gating on
     `enabled` would mean each voice note uploads the audio to Meta, waits for
     the (#200), and only then falls back. Seconds of extra silence on a person
     who is waiting for their sponsor, on every single voice note, in exchange
     for nothing. */
  if (metacloud.outbound) {
    try {
      const sent = await metacloud.sendVoiceNote(toPhone, fs.readFileSync(audioFilePath), replyTo);
      console.log(`[WhatsApp] voice note via Meta (${sent.messageId})`);
      return sent;
    } catch (metaErr) {
      console.error('[WhatsApp] Meta voice note failed, falling back to Twilio:', metaErr.message);
    }
  }

  /* Fetch our own URL from the public internet before handing it to Twilio.
     Twilio reports a failed media download as 63019 asynchronously, long after
     messages.create() has resolved, so by the time it is known the reply is
     already lost and there is nothing left to fall back to. This does the same
     round trip Twilio is about to do, through the same proxy, and turns a
     silent delivery failure into an ordinary error we can still recover from. */
  const publicAudioUrl = `${process.env.RENDER_EXTERNAL_URL}/media/${filename}`;

  const probe = await fetch(publicAudioUrl, { method: 'GET' })
    .then(async (r) => ({ status: r.status, type: r.headers.get('content-type'), bytes: (await r.arrayBuffer()).byteLength }))
    .catch((e) => ({ status: 0, type: null, bytes: 0, error: e.message }));

  if (probe.status !== 200 || !probe.bytes) {
    throw new Error(
      `media URL not fetchable (status=${probe.status} bytes=${probe.bytes} type=${probe.type}${probe.error ? ' err=' + probe.error : ''})`
    );
  }
  console.log(`[WhatsApp] media reachable: ${probe.bytes} bytes as ${probe.type}`);

  return requireTwilio().messages.create({
    from: TWILIO_WHATSAPP_NUMBER,
    to: toPhone,
    mediaUrl: [publicAudioUrl],
  });
}

/* ── Blue ticks ──────────────────────────────────────────────────────────────
   Two grey ticks mean "a server took this". Two blue ticks mean "somebody read
   it". For a sponsor, that difference is the whole point: the person on the
   other end needs to know they were heard, and they need to know it straight
   away, not whenever we finish thinking.

   Twilio has no standalone mark-as-read call for inbound WhatsApp. It marks the
   message read as a side effect of the typing indicator, so that is what this
   sends, and the typing bubble that comes with it is a bonus rather than the
   goal. It matters most on voice notes: download, transcribe, think, synthesise
   and upload is a long silence to sit in front of.

   Public Beta at Twilio, explicitly outside their SLA, so it is treated as
   something that may vanish without notice. Never awaited, short timeout, and
   every failure is swallowed after logging. A read receipt must never be able
   to slow down or take out an actual reply.

   The 25-second cap Twilio documents applies to the typing bubble only. The
   blue ticks stay. */
const TYPING_INDICATOR_URL = 'https://messaging.twilio.com/v3/Indicators/Typing.json';

async function markAsRead(messageSid) {
  if (!messageSid) {
    console.warn('[WhatsApp] no MessageSid on webhook — cannot mark as read');
    return;
  }

  /* A Meta id means the message came in through the Cloud API webhook, so the
     read receipt has to go back the same way. Routed on the SHAPE of the id
     rather than on a flag, because the id is the thing that actually decides
     which API can accept it, and during a switchover both shapes can be in
     flight at once.

     ⭐ Worth noting what changes here: Twilio has no standalone mark-as-read
     call at all, so on that path the blue ticks are a side effect of the typing
     indicator. Meta has a real one and takes the typing indicator in the same
     call, so after the migration we get on purpose what we were getting by
     accident. */
  if (/^wamid\./i.test(messageSid)) {
    return metacloud.markRead(messageSid);
  }
  /* Twilio documents this field as needing an SM or MM SID. Checked rather than
     assumed, so that if the prefix ever changes the log says why the ticks went
     grey instead of leaving somebody to guess. */
  if (!/^(SM|MM)/.test(messageSid)) {
    console.warn(`[WhatsApp] unexpected MessageSid shape "${messageSid}" — skipping read receipt`);
    return;
  }
  await axios.post(
    TYPING_INDICATOR_URL,
    { channel: 'WHATSAPP', messageId: messageSid },
    {
      auth: {
        username: process.env.TWILIO_ACCOUNT_SID,
        password: process.env.TWILIO_AUTH_TOKEN,
      },
      timeout: 5000,
    }
  );
}

/* ── Main entry point: handle one incoming Twilio WhatsApp webhook ────────────
   Called from server.js POST /api/whatsapp/webhook.
   `getSponsorReply`  = the shared Claude function from server.js
   `expressApp`       = the Express app instance (needed to serve audio files)
   
   `hooks.keepUnanswered(userId, text, { viaVoice, sentText })` = saves a
                        message whose reply failed, with what they got instead

   Returns TwiML string that server.js must send back to Twilio immediately.
   Claude's reply is sent async via REST API after returning the TwiML. */
async function handleIncomingMessage(req, getSponsorReply, expressApp, hooks = {}) {
  /* One message, already parsed and already signature-checked, handed over by
     the Meta webhook route in server.js. Everything from step 4 down is about
     the person and the conversation rather than the carrier, so the two paths
     join here rather than being written twice: the whole point is that a
     migration must not fork the reply logic, because the second copy is the one
     that quietly stops matching. */
  const viaMeta = !!req.metaMessage;
  const meta = req.metaMessage || null;

  // ── 1. Security check ──────────────────────────────────────────────────────
  /* Meta signs with the app secret over the raw body, which server.js has
     already verified before calling us. Running Twilio's validator over a Meta
     request would fail every time and reject a legitimate message. */
  if (!viaMeta && !validateTwilioSignature(req)) {
    console.warn('[WhatsApp] Invalid Twilio signature — request rejected');
    return { twiml: '<Response></Response>', rejected: true };
  }

  // ── 2. Parse the payload ───────────────────────────────────────────────────
  const fromPhone = viaMeta ? meta.fromPhone : req.body.From;    // "whatsapp:+923001234567"
  const messageBody = viaMeta ? (meta.text || '') : (req.body.Body || '');
  /* Twilio's "SM…"/"MM…" or Meta's "wamid.…". markAsRead routes on the shape. */
  const messageSid = viaMeta ? meta.wamid : req.body.MessageSid;
  const numMedia = viaMeta ? (meta.isAudio ? 1 : 0) : parseInt(req.body.NumMedia || '0', 10);
  /* Twilio gives a URL to fetch; Meta gives an id to look up. Only one of these
     is ever set, and the download step below picks on that basis. */
  const mediaUrl = viaMeta ? null : req.body.MediaUrl0;
  const mediaId = viaMeta ? meta.mediaId : null;
  const mediaType = viaMeta ? (meta.mediaType || '') : (req.body.MediaContentType0 || '');
  const isAudio = viaMeta ? !!meta.isAudio : (numMedia > 0 && mediaType.startsWith('audio/'));
  const isText = viaMeta
    ? (!meta.isAudio && messageBody.trim().length > 0)
    : (numMedia === 0 && messageBody.trim().length > 0);
  /* Meta only. Twilio never delivered reactions at all, which is why nothing
     downstream was ever written to expect one. */
  const isReaction = viaMeta ? !!meta.isReaction : false;
  const incomingEmoji = viaMeta ? (meta.reactionEmoji || '') : '';
  const reactedTo = viaMeta ? (meta.reactedTo || null) : null;

  /* Turn the ticks blue, first thing, for every message that reaches us. Before
     the transcription, before Claude, before anything that takes time, and
     without waiting for the result. Whatever they sent and whatever we end up
     saying back, being read is not conditional on any of it. */
  markAsRead(messageSid).catch((e) =>
    console.error('[WhatsApp] read receipt failed:',
      (e.response && e.response.status) || '', e.message));

  // ── 3. Respond to Twilio immediately with empty TwiML ─────────────────────
  // This prevents Twilio's 15-second timeout while Claude thinks.
  // We'll send Claude's reply separately via REST API below (async).
  const emptyTwiML = '<Response></Response>';

  // ── 4. Process asynchronously (don't await — return TwiML first) ──────────
  /* Marked from the first moment until the reply is out, so the sponsor never
     sends a first message on top of a reply it is still writing (followup.js).
     Not for a reaction, which is not a message and gets no reply. */
  const answeringId = waUserId(fromPhone);
  if (!isReaction) followup.startAnswering(answeringId);
  /* What went to the sponsor, and whether its reply came back (and so was
     saved by getSponsorReply). Read in the catch below. */
  let heard = null;
  let heardByVoice = false;
  let answered = false;
  (async () => {
    try {
      let userMessageText;

      /* ── A reaction is not a message, and must never draw a reply ──────────
         THE BUG THIS KILLS. A reaction used to reach the unsupported branch
         below and get answered with "I can receive text and voice messages.
         Please try sending one of those!". That branch returns before
         waitForThemToFinish(), so nothing batched it: one reply per reaction,
         instantly. Matt put ❤️ 👍 🙏 👎 on four messages and got the same
         sentence back four times, which is the screenshot he sent on 7 Sep.

         SILENCE IS THE CORRECT BEHAVIOUR, not a lesser version of answering.
         Somebody who taps a heart on your message has not asked you anything,
         and a sponsor who writes back every time you tap one is the exact
         sameness the prompt spends a whole section warning against. A person
         would notice it and say nothing.

         RECORDED, THOUGH, because until now a reaction left no trace anywhere.
         Not in `messages` (this branch returns long before history is written)
         and not in `account_events`, so Matt could see four emoji on his phone
         while the conversation reader showed nothing at all. An event costs one
         insert and makes it visible.

         ⚠️ NOT stored as a message turn on purpose. Putting it in `messages`
         would feed it to the model as if they had spoken, and "👍" as a
         conversational turn is how you get a sponsor replying to punctuation.
         Reacting to what they reacted TO needs the WhatsApp message id kept
         against each stored message, which is a schema change and Matt's
         larger ask, deliberately not smuggled in here. */
      if (isReaction) {
        console.log(
          `[WhatsApp] reaction ${incomingEmoji || '(removed)'} from ${maskPhone(fromPhone)} — recorded, not answered`);
        db.recordEvent(waUserId(fromPhone), 'reaction_received', {
          emoji: incomingEmoji || null,
          removed: !incomingEmoji,
          reactedTo,
        }, 'whatsapp').catch((e) =>
          console.warn('[WhatsApp] could not record a reaction:', e.message));
        return;
      }

      if (isAudio && (mediaUrl || mediaId)) {
        console.log(`[WhatsApp] Voice note from ${maskPhone(fromPhone)} — transcribing...`);

        /* Two carriers, two ways to get the bytes, one file path out. Whisper
           wants something on disk, so the Meta branch writes what it fetched to
           the same temp directory the Twilio branch downloads into, and
           everything after this line is identical for both. */
        let audioPath;
        if (mediaId) {
          const got = await metacloud.downloadMedia(mediaId);
          audioPath = path.join(os.tmpdir(), `wa-incoming-${Date.now()}.ogg`);
          fs.writeFileSync(audioPath, got.buffer);
          console.log(`[WhatsApp] voice note via Meta: ${got.bytes} bytes as ${got.mimeType}`);
        } else {
          audioPath = await downloadAudio(mediaUrl);
        }

        const heardIn = await language.languageOf(db, waUserId(fromPhone)).catch(() => 'en');
        userMessageText = await transcribeAudio(audioPath, heardIn);
        console.log(`[WhatsApp] Transcribed voice note from ${maskPhone(fromPhone)}: ${String(userMessageText || '').length} chars`);
      } else if (isText) {
        userMessageText = messageBody;
        console.log(`[WhatsApp] Text from ${maskPhone(fromPhone)}: ${String(userMessageText || '').length} chars`);
      } else {
        console.log(`[WhatsApp] Unsupported message type from ${maskPhone(fromPhone)} — skipping`);
        await sendTextReply(fromPhone, "I can receive text and voice messages. Please try sending one of those!");
        return;
      }

      const userId = waUserId(fromPhone);

      /* Wait for them to stop typing. Returns null when another message
         arrived while we waited, in which case that call answers for all of
         it and this one steps aside. */
      const settled = await waitForThemToFinish(userId, {
        text: userMessageText, wamid: messageSid, isAudio,
      });
      if (!settled) {
        console.log(`[WhatsApp] ${maskPhone(fromPhone)} is still typing — letting the later message answer`);
        return;
      }
      /* Every leaving message ends with "reply to this message and we will
         stop it", and this is that reply arriving. It cannot be left to the
         sponsor: Claude answers as their sponsor and has no way to cancel a
         deletion, so without this the invitation is a promise nothing keeps.
         Fire and forget, never awaited: an alert must not be able to delay or
         take out somebody's reply. */
      db.getDeletionRequest(userId)
        .then((pending) => {
          if (!pending || pending.status !== 'pending') return;
          return db.getUser(userId).catch(() => null).then((u) => {
            alerts.leavingReply({
              name: (u && u.name) || null, userId,
              scheduledFor: pending.scheduled_for,
            });
          });
        })
        .catch((e) => console.warn('[WhatsApp] pending-deletion check failed:', e.message));

      /* Not open to new numbers from Africa or Iran (Matt, 28 Nov 2026;
         signup-countries.js). Only a number with no account yet: a member
         keeps their sponsor, and a database we cannot read lets them through.
         One short line, once, then nothing: no account, no CRM contact, no
         sponsor reply. Before the access gate, which would otherwise answer a
         stranger with a "paused" notice. */
      const closedIn = signupCountries.closedCountry(fromPhone);
      if (closedIn) {
        const member = await db.getUser(userId).catch(() => 'unknown');
        if (!member) {
          if (signupCountries.firstTurnAway(userId)) {
            await sendTextReply(fromPhone, signupCountries.MESSAGE)
              .catch((e) => console.warn(`[signup] closed-country notice not delivered: ${e.message}`));
          }
          console.log(`[signup] ${maskPhone(fromPhone)} not signed up: not open in ${closedIn}`);
          return;
        }
      }

      /* The one gate in the product. Off unless ACCESS_ENFORCEMENT is on, and
         it fails open on every uncertainty, including a database it cannot
         reach. Placed after the typing wait so somebody sending three messages
         gets one answer rather than three, and before the model call so a
         paused account costs nothing. */
      const state = await access.accessState(userId, { db }).catch(() => ({ allowed: true }));
      if (!state.allowed && !(await access.needsSponsorNow(userId, settled.text, { db }))) {
        const already = await access.toldRecently(userId, { db });
        if (!already) {
          const u = await db.getUser(userId).catch(() => null);
          const token = await db.getOrCreateSettingsToken(userId).catch(() => null);
          const first = String((u && u.name) || '').trim().split(/\s+/)[0];
          const lang = await language.languageOf(db, userId).catch(() => 'en');
          const link = token ? `${SITE_URL}/ai-sponsor-settings.html?t=${token}#plan` : null;
          await sendTextReply(fromPhone, access.pausedText({ first, plan: state.plan, link, lang }))
            .catch((e) => console.warn(`[access] paused notice not delivered: ${e.message}`));
          db.recordEvent(userId, 'access_paused_notice', { reason: state.reason }, 'access')
            .catch(() => {});
        }
        console.log(`[access] ${userId} is paused (${state.reason})${already ? ', already told today' : ''}`);
        return;
      }

      userMessageText = settled.text;
      const replyToId = settled.wamid;
      const cameByVoice = settled.anyAudio;
      if (settled.messageCount > 1) {
        console.log(`[WhatsApp] answering ${settled.messageCount} messages from ${maskPhone(fromPhone)} together`);
      }

      /* A heart on the message itself, when somebody says they are doing
         better. Sent before the reply so it lands the way a person reacts:
         acknowledgement first, words after.

         Not awaited, and every failure is swallowed. This is a grace note and
         it must never be able to delay or take out the reply. Needs the Meta
         path, because reacting requires WhatsApp's own message id and the
         Twilio webhook never gave us one. Off unless META_WA_REACTIONS=1, so
         it ships dark and Matt sees it when he is ready rather than when it
         happens to be deployed. */
      if (process.env.META_WA_REACTIONS === '1' && replyToId && deservesReaction(userMessageText)) {
        const holdBack = reactionHeldBack(waUserId(fromPhone));
        noteReaction(waUserId(fromPhone), !holdBack);
        if (holdBack) {
          console.log(`[WhatsApp] reaction held back for ${maskPhone(fromPhone)}: not two in a row`);
        } else {
          const emoji = reactionEmoji(userMessageText);
          console.log(`[WhatsApp] reacting ${emoji || 'default'} to ${maskPhone(fromPhone)}`);
          metacloud.sendReaction(fromPhone, replyToId, emoji)
            .catch((e) => console.error('[WhatsApp] reaction failed:', e.message));
        }
      }


      // ── 5. Get Claude's reply ────────────────────────────────────────────
      // Uses the SAME getSponsorReply() function as the web chat —
      // identical AI sponsor behavior, conversation memory, crisis protocol.

      // Record them in GHL + the DB (Phase 5). Not awaited: the reply must never
      // wait on the CRM, and must still go out if the CRM is down.
      /* Does this message carry a link code from a registration? If so, the
         number it arrived from is proof, and it beats whatever they typed into
         the form. Bind before anything else, so the reply that follows already
         comes from the sponsor they built rather than a stranger. */
      await bindLinkCode(userMessageText, userId, fromPhone.replace('whatsapp:', ''));

      captureWhatsAppUser(userId, fromPhone.replace('whatsapp:', '')).catch(() => {});

      /* Is this the first thing they have ever said to us? Must be asked BEFORE
         getSponsorReply(), which appends this message to their history.
         getHistory() returns null when the DB is off, and an unknown answer has
         to count as "no": an unexpected voice note is worse than a missing one. */
      const prior = await db.getHistory(userId, 1).catch(() => null);
      const isFirstContact = Array.isArray(prior) && prior.length === 0;

      /* Their sponsor as they built it. Registration mirrors the profile onto
         this same wa- key (see /register), so someone who signed up on the web
         is met by the sponsor they set up rather than a stock one. */
      const profile = await db.getProfile(userId).catch(() => null);

      /* What language this is in, and whether it asks for a voice note or for
         text only, in any language (see language.js). The English phrase lists
         below still decide English messages exactly as they always have; this
         only adds the same requests in the other fifteen. null means the read
         failed, and everything carries on as it did before this existed.

         Their language only changes when they ask for one (Mariam, Oct 14):
         writing in another language changes nothing. replyLanguage is always
         their language, and the reply is told it. See decideLanguage. */
      /* The same read also says whether they want check-ins (Mariam, Sep 17:
         check-ins are on request). If the sponsor offered them last time and
         they have not answered yet, the offer is given as context, because the
         answer is usually just "yes please". */
      const checkinOfferWaiting = !!(profile && profile.checkinOffered &&
        profile.checkinOptIn !== true && profile.checkinOptIn !== false);
      const { read, replyLanguage } = await language.noteLanguage(db, userId, userMessageText, profile,
        { checkinOffered: checkinOfferWaiting });
      await require('./checkin').noteWish(db, userId, read, profile);
      const notEnglish = !!read && read.language !== 'en' && read.language !== 'unclear';

      /* Voice in, voice back. Asked for, voice back. Otherwise text, unless the
         sponsor itself decides this one is worth speaking. The model is told
         which of these is happening so it never describes the channel wrongly
         to the person using it. */
      /* The read counts in English too (Mariam, Oct 14): it was only used for
         the other languages, so an English request the phrase list missed, a
         typo or unusual wording, was not a request at all. The phrase list
         still catches the common ones when the read times out, and an obvious
         "I sent you one" / "stop sending" still wins over the read. */
      const askedForVoice = !cameByVoice &&
        (asksForVoice(userMessageText) ||
         (!!read && read.asksForVoice && !NOT_A_VOICE_REQUEST.test(userMessageText)));
      if (askedForVoice) console.log(`[WhatsApp] ${maskPhone(fromPhone)} asked for a voice note in text`);

      /* "Just text me". Written down the moment they say it, and cleared the
         moment they ask to hear the sponsor again, so it is reversible in one
         sentence rather than through a settings page. Read below, where it
         beats even "voice in, voice back": somebody who talks because typing is
         hard can still want to read the answer, which is exactly the case that
         found this. */
      /* Read across every identity this person holds, not just the row in front
         of us. A registration is keyed reg- and the same human on WhatsApp is
         keyed wa-, and a preference that only counts on one of them is a
         preference that stops working the day something links them. Asked for
         once, honoured everywhere, for good. */
      let textOnly = !!(profile && profile.textOnly);
      if (!textOnly) {
        try {
          for (const id of await db.findAllIdentities(userId)) {
            if (id === userId) continue;
            const other = await db.getProfile(id);
            if (other && other.textOnly) { textOnly = true; break; }
          }
        } catch (e) {
          console.warn('[WhatsApp] could not check other identities for text-only:', e.message);
        }
      }
      if (asksForTextOnly(userMessageText) || (notEnglish && read.asksForTextOnly && !askedForVoice)) {
        textOnly = true;
        db.findAllIdentities(userId)
          .then((ids) => Promise.all(ids.map((id) => db.saveProfile(id, { textOnly: true }))))
          .catch((e) => console.warn('[WhatsApp] could not save text-only preference:', e.message));
        console.log(`[WhatsApp] ${maskPhone(fromPhone)} asked for text only, saved`);
      } else if (askedForVoice && textOnly) {
        textOnly = false;
        /* saveProfile drops empty values, so false has to be written as a
           deletion of the key rather than a value. clearProfileField already
           exists for exactly this, and is what programChangedFrom uses. */
        db.findAllIdentities(userId)
          .then((ids) => Promise.all(ids.map((id) => db.clearProfileField(id, 'textOnly'))))
          .catch((e) => console.warn('[WhatsApp] could not clear text-only preference:', e.message));
        console.log(`[WhatsApp] ${maskPhone(fromPhone)} asked for voice again, text-only cleared`);
      }

      const requestedVoice = (cameByVoice || askedForVoice) && !(textOnly && !askedForVoice);

      /* "I moved to Germany". 29 Oct: the sponsor said thanks for telling
         it and kept nothing, because the zone came from their Georgian
         number on every message. Saved to every identity the moment they say
         it, and handed to this reply directly so it is right straight away
         rather than one message later. Only where they live: somebody away for
         a week is not moved, and their own "it's 9pm here" still wins in the
         conversation, which the time block already tells the sponsor. */
      const livesIn = timezones.validZone(read && read.livesIn);
      if (livesIn && livesIn !== (profile && profile.zone)) {
        db.findAllIdentities(userId)
          .then((ids) => Promise.all(ids.map((id) => db.saveProfile(id, { zone: livesIn }))))
          .catch((e) => console.warn('[WhatsApp] could not save where they live:', e.message));
        console.log(`[WhatsApp] ${maskPhone(fromPhone)} lives in ${livesIn} now, saved`);
      }

      /* Passed in and read back out afterwards: getSponsorReply sets
         modelWantsVoice on this object when the reply came back marked. */
      const ctx = {
        channel: 'whatsapp', viaVoice: cameByVoice,
        replyIsSpoken: requestedVoice, textOnly,
        replyLanguage,
        // Real news in their life lets one question through (see server.js).
        sharesNews: !!(read && read.sharesNews),
        zone: livesIn || timezones.validZone(profile && profile.zone),
      };
      heard = userMessageText;
      heardByVoice = !!cameByVoice;
      const replyText = await getSponsorReply(userId, userMessageText, ctx);
      answered = true;
      console.log(`[WhatsApp] Claude reply to ${maskPhone(fromPhone)}: ${String(replyText || '').length} chars`);

      /* Quote their message when the reply would otherwise land under an old
         conversation, or when they sent a voice note and it should be obvious
         which one was listened to. Meta-only: quoting needs WhatsApp's own
         message id, which the Twilio path never gave us. */
      const quoteId = (metacloud.outbound && replyToId &&
                       shouldQuote({ messageCount: settled.messageCount }))
        ? replyToId : null;
      if (quoteId) console.log(`[WhatsApp] quoting their message in the reply to ${maskPhone(fromPhone)}`);

      /* Work out what medium this actually goes in, in the order that matters:
         the safety guard wins over everyone, then what they asked for, then
         what the sponsor chose, then restraint. */
      let replyAsVoice;
      const blocked = textOnlyReason(replyText);
      if (blocked) {
        replyAsVoice = false;
        console.log(`[WhatsApp] forcing text to ${maskPhone(fromPhone)}: ${blocked}`);
      } else if (textOnly && !askedForVoice) {
        /* They asked for text, so the sponsor does not get to overrule it by
           deciding this one is worth speaking. Only they can lift it. */
        replyAsVoice = false;
        console.log(`[WhatsApp] text only for ${maskPhone(fromPhone)}, as they asked`);
      } else if (requestedVoice) {
        replyAsVoice = true;
      } else if (ctx.modelWantsVoice && lastReplyWasUnpromptedVoice.get(userId)) {
        replyAsVoice = false;
        console.log(`[WhatsApp] sponsor chose voice for ${maskPhone(fromPhone)}, held back: not twice in a row`);
      } else if (ctx.modelWantsVoice) {
        replyAsVoice = true;
        console.log(`[WhatsApp] sponsor chose to speak to ${maskPhone(fromPhone)}`);
      } else {
        replyAsVoice = false;
      }

      /* The sponsor chose to speak on its own. Their message was not checked
         above (they did not ask for voice), so the reply is checked here, and
         goes as text without a word about it: they never asked to hear it. */
      if (replyAsVoice && !requestedVoice && !(await voices.canSpeak(replyText))) {
        replyAsVoice = false;
        console.log(`[WhatsApp] forcing text to ${maskPhone(fromPhone)}: reply is in a language voice notes cannot speak`);
      }

      // Only an UNPROMPTED voice note arms the not-twice-in-a-row rule.
      lastReplyWasUnpromptedVoice.set(userId, replyAsVoice && !requestedVoice);

      // ── 6/7. Reply in the medium they used, or the one they asked for ────
      if (replyAsVoice) {
        /* Voice back, but never at the cost of the reply itself. Synthesis or
           media delivery can fail (a provider blip, Twilio failing to fetch the
           file), and until now that meant somebody who reached out got complete
           silence. On this product that is the worst failure available: the
           person assumes they were ignored. If the voice note cannot be sent,
           the words still go. */
        try {
          /* The spoken copy, not the one that came back. getSponsorReply returns
             the reply with its direction tags already taken out, because every
             other path from here ends up in front of somebody's eyes. ctx holds
             the version that still carries them, and this is the only place it
             is used. Falls back to the plain text if the split ever stops
             happening, which costs a flat-sounding voice note rather than a
             missing one. */
          const audioPath = await synthesizeSpeech(ctx.spokenText || replyText, profile && profile.sponsorVoice);
          await sendAudioReply(fromPhone, audioPath, expressApp, quoteId);
        } catch (voiceErr) {
          console.error('[WhatsApp] voice reply failed, falling back to text:', voiceErr.message);
          await sendTextReply(fromPhone, replyText, quoteId);
        }
      } else {
        await sendTextReply(fromPhone, replyText, quoteId);

        /* The one deliberate exception to text-in-text-back: the spoken hello.
           People choose their sponsor's voice on the last screen of registration
           and then arrive here by tapping a link that sends TEXT, so without
           this they could talk for weeks and never once hear the voice they
           picked. Once, on first contact only.
           Not awaited: the text reply has already gone out, and a TTS or Twilio
           hiccup must never turn a delivered reply into an error. */
        if (isFirstContact) {
          sendFirstVoiceNote(fromPhone, profile, expressApp)
            .catch((e) => console.error('[WhatsApp] first voice note failed:', e.message));
        }
      }

      /* First contact, once, whichever way we just replied: offer the number as
         a contact card they can save with one tap. The top line of their header
         is read from their own address book, so this is the only thing that
         changes what people see without waiting on Meta's display name review.

         META_WA_CONTACT_CARD_NAME sends the same name to everybody, which is the
         brand answer. Left unset, each person gets the sponsor name THEY chose,
         which is the answer Mariam picked on Aug 19. If neither exists we send
         nothing at all: falling back to a generic name would hand somebody a
         contact they did not ask for and did not name.

         Off unless META_WA_CONTACT_CARD=1, and never awaited, on the same rule
         as the spoken hello: a card that fails must not turn a reply that was
         delivered into an error. */
      if (isFirstContact && process.env.META_WA_CONTACT_CARD === '1' && metacloud.outbound) {
        const cardName = String(
          process.env.META_WA_CONTACT_CARD_NAME || (profile && profile.sponsorName) || ''
        ).trim();
        if (cardName) {
          metacloud.sendContactCard(fromPhone, cardName)
            .catch((e) => console.error('[WhatsApp] contact card failed:', e.message));
        }
      }

    } catch (err) {
      console.error('[WhatsApp] Error processing message:', err.message);
      /* Send a graceful fallback message to the user so they aren't left hanging.
         Wording from Mariam, 25 Nov 2026, after Matt flagged the old "I'm having
         a moment, please try again in a few seconds" as not human: it promised
         seconds during an outage that lasted hours. No time promise, and a way
         to reach a person if it cannot wait. */
      let fallbackSent = false;
      try {
        await sendTextReply(fromPhone, FALLBACK_REPLY);
        fallbackSent = true;
      } catch (sendErr) {
        console.error('[WhatsApp] Failed to send fallback message:', sendErr.message);
      }
      /* Their message never reached a reply. Kept, with the apology they did
         get, so the next reply and the sponsor's next look (followup.js) know
         it is still waiting. Only when the apology really went out (both turns
         are saved, so the history still alternates and stays true) and only
         when the sponsor was unreachable (sponsorUnreachable). */
      if (fallbackSent && heard && !answered && !isReaction && sponsorUnreachable(err) &&
          typeof hooks.keepUnanswered === 'function') {
        try {
          await hooks.keepUnanswered(answeringId, heard, { viaVoice: heardByVoice, sentText: FALLBACK_REPLY });
          console.log(`[WhatsApp] kept the unanswered message from ${maskPhone(fromPhone)}`);
        } catch (keepErr) {
          console.error('[WhatsApp] could not keep the unanswered message:', keepErr.message);
        }
      }
    } finally {
      if (!isReaction) followup.doneAnswering(answeringId);
    }
  })();

  return { twiml: emptyTwiML };
}

/* Send a one-off voice note outside the reply flow. Used by the settings page so
   that changing your sponsor's voice is answered IN the new voice, which is the
   only way the change is actually perceivable, and the same reasoning as the
   spoken hello. Subject to the usual 24h window: fine in practice, because they
   only have the link because they were just talking to their sponsor. */
async function sendVoiceNote(toPhone, text, voice, expressApp) {
  const audioPath = await synthesizeSpeech(text, voice);
  return sendAudioReply(toPhone, audioPath, expressApp);
}

/* Deleting someone has to clear this process's "already captured" guard too,
   or a person who deletes and later comes back is silently skipped by
   captureWhatsAppUser until the next deploy. */
function clearCapturedNumber(userId) {
  capturedNumbers.delete(userId);
  // Someone who deletes and comes back is a clean slate, including the
  // not-twice-in-a-row guard. Otherwise their first reply back could be held
  // to text because of a voice note sent to the person they used to be.
  lastReplyWasUnpromptedVoice.delete(userId);
}

module.exports = {
  FALLBACK_REPLY,
  sponsorUnreachable,
  clearCapturedNumber,
  handleIncomingMessage,
  sendTextReply,
  sendVoiceNote,
  validateTwilioSignature,
};
