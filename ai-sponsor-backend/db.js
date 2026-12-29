// ─── Persistent store (Postgres) — the product's first real database ─────────
// Solves what RAM + GHL can't: actual per-day usage ("did they chat today?"),
// durable sign-up dates, and later cross-device login + conversation memory.
//
// Guarded like every optional module: no DATABASE_URL → everything no-ops and
// the server runs exactly as before. Point DATABASE_URL at a free Neon/Supabase
// Postgres and it comes alive on the next deploy (tables self-create at boot).

// Message content and memory digests are encrypted before they're written and
// decrypted on the way out — see fieldcrypto.js for what that does and doesn't
// protect. Pass-through when no key is configured.
const fc = require('./fieldcrypto');

const enabled = !!process.env.DATABASE_URL;

let pool = null;
if (enabled) {
  const { Pool } = require('pg');
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }, // hosted free tiers (Neon/Supabase) need SSL
    max: 3,                             // Render free tier — keep the pool tiny
  });
  pool.on('error', (err) => console.error('[DB] pool error:', err.message));
}

async function init() {
  if (!enabled) {
    console.log('DB NOT configured (DATABASE_URL missing) — running memory-only, as before.');
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      user_id        TEXT PRIMARY KEY,
      name           TEXT,
      email          TEXT,
      phone          TEXT,
      ghl_contact_id TEXT,
      sponsor_name   TEXT,
      sponsor_style  TEXT,
      program        TEXT,
      stage          TEXT,
      access         TEXT,
      signup_date    TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_active    TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS activity_days (
      user_id  TEXT NOT NULL,
      day      DATE NOT NULL,
      messages INT  NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day)
    );
    CREATE TABLE IF NOT EXISTS profiles (
      user_id    TEXT PRIMARY KEY,
      profile    JSONB NOT NULL DEFAULT '{}',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS messages (
      id         BIGSERIAL PRIMARY KEY,
      user_id    TEXT NOT NULL,
      role       TEXT NOT NULL,
      content    TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS messages_user_idx ON messages (user_id, id);
  `);
  // Added Jul 2026 with the Stripe→GHL sync. Separate from the CREATE above so
  // the existing live table picks them up (CREATE TABLE IF NOT EXISTS is a no-op
  // once the table exists). invoice.payment_failed only carries a Stripe customer
  // id, so stripe_customer_id is the only way back to the user.
  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id     TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT;
    CREATE INDEX IF NOT EXISTS users_stripe_customer_idx ON users (stripe_customer_id);
    -- How they found us. acquired_from is the resolved label the dashboard groups
    -- on; the raw utm/referrer are kept so a wrong label can always be re-derived
    -- rather than lost.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS acquired_from TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS utm_source    TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS utm_medium    TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS utm_campaign  TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS referrer      TEXT;
    -- The first page they ever saw on the site, in words ("Homepage",
    -- "Blog: What is Debtors Anonymous..."). First touch, so written once and
    -- never overwritten. Only exists for people who signed up from 12 Nov 2026:
    -- before then the browser sent the page but nothing kept it.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS first_page    TEXT;
    -- Rolling long-term memory. We only ever send Claude the recent window of
    -- turns, so anything older would silently fall out of recall. memory_digest
    -- is a running summary of the durable facts (names, dates, triggers,
    -- commitments) from turns that have aged out of that window; _upto is the
    -- highest message id already folded in, so we never re-summarize a turn.
    /* When somebody's free beta access runs out. Nothing enforces this and
       nothing should until Matt has decided what happens at the end: the point
       is that the date exists and can be seen, because "6 months free" was
       promised in the signup copy and was being counted by nobody. Stamped the
       first time an account becomes Beta and never moved afterwards, so a later
       write cannot quietly extend somebody's free run. */
    ALTER TABLE users ADD COLUMN IF NOT EXISTS beta_expires_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS memory_digest      TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS memory_digest_upto BIGINT DEFAULT 0;

    /* Was this said out loud or typed? The product has taken voice notes since
       August and transcribed them straight into the content column, throwing the fact
       away at the door. So nothing could tell afterwards, not the sponsor and
       not the dashboard, and Matt asked for exactly that split.

       Deliberately NULL for everything written before this existed. Those rows
       are unknown, not text, and anything reading this must say so rather than
       quietly counting months of voice notes as typing. */
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS medium TEXT;
  `);
  // Beta invite codes, server-side so they're not readable in the page source
  // and can be turned off without a deploy (just UPDATE active = false).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS beta_codes (
      code       TEXT PRIMARY KEY,
      active     BOOLEAN NOT NULL DEFAULT true,
      label      TEXT,
      redeemed   INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    UPDATE beta_codes SET code = 'SPONSOR-BETA-USER', label = 'renamed shared beta code, Aug 2026'
      WHERE code = 'SPONSOR-7KX4Q9';
    INSERT INTO beta_codes (code, label) VALUES ('SPONSOR-BETA-USER', 'renamed shared beta code, Aug 2026')
      ON CONFLICT (code) DO NOTHING;
    /* How many days of free access a code gives. Empty means the original six
       months. AAFOUNDER and NAFOUNDER (Matt, 5 Nov: 60 days free, a separate
       code per WhatsApp group so each can be tracked) are set to 60. */
    ALTER TABLE beta_codes ADD COLUMN IF NOT EXISTS days INT;
    -- Which code each person joined with, so AA and NA sign-ups can be told apart.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS beta_code TEXT;
  `);
  // Every call to an admin-gated route (currently just /api/history/:userId,
  // which returns full decrypted conversation content) gets a row here —
  // success or failure, so a leaked/guessed ADMIN_API_KEY leaves a trail
  // instead of silently reading someone's history. Query directly in Neon;
  // no UI built for this yet.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_access_log (
      id         BIGSERIAL PRIMARY KEY,
      route      TEXT NOT NULL,
      target_id  TEXT,
      success    BOOLEAN NOT NULL,
      ip         TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  /* Links that let someone change their sponsor's name or voice from WhatsApp.
     The token stands in for their identity so the URL never has to carry their
     phone number: WhatsApp renders link previews, other people see their phone,
     and URLs end up in history and logs. On a recovery product that matters.

     In Postgres rather than memory on purpose. This backend sleeps on Render's
     free tier, and a link the sponsor sent an hour ago has to still work when
     the instance wakes up. */
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sponsor_tokens (
      token      TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sponsor_tokens_user_idx ON sponsor_tokens (user_id);
  `);

  /* Did what we sent actually arrive, and did anybody open what it linked to?

     Until now the honest answer to both was "we do not know". The send call
     returning ok only means Meta ACCEPTED the message; whether it was delivered,
     read or refused (131047 outside the 24 hour window, 131049 marketing cap)
     comes back later as a status callback, and the webhook used to throw those
     away. So `delivered_at` on a weekly review meant "Meta took it".

     Metadata only, on purpose: a message id, who it was for, what kind of thing
     it was and what happened to it. Never the text. Tracked kinds are the
     weekly review and the trial-ending notice, the two messages whose whole
     point is that a person notices them.

     settings_opens is one row per VISIT to the settings page (throttled to one
     per person per ten minutes), so "opened within three days of the weekly
     message" can be asked without storing the token itself.

     Both hold a user_id, so both are in purgeUserData below. */
  await pool.query(`
    CREATE TABLE IF NOT EXISTS outbound_messages (
      wamid        TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL,
      kind         TEXT NOT NULL,
      via          TEXT,
      sent_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      status       TEXT NOT NULL DEFAULT 'accepted',
      delivered_at TIMESTAMPTZ,
      read_at      TIMESTAMPTZ,
      failed_at    TIMESTAMPTZ,
      error_code   TEXT,
      error_title  TEXT
    );
    CREATE INDEX IF NOT EXISTS outbound_user_idx ON outbound_messages (user_id, sent_at DESC);
    CREATE TABLE IF NOT EXISTS settings_opens (
      id        BIGSERIAL PRIMARY KEY,
      user_id   TEXT NOT NULL,
      opened_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS settings_opens_user_idx ON settings_opens (user_id, opened_at DESC);
    /* The sponsor texting first (followup.js). One row per person, rewritten
       every time they write, so a newer message always replaces an older plan.
       A row, not a timer: a restart or a deploy must not lose a planned
       message, and must not send one twice. No message text is kept here. */
    CREATE TABLE IF NOT EXISTS sponsor_followups (
      user_id      TEXT PRIMARY KEY,
      last_user_at TIMESTAMPTZ NOT NULL,
      due_at       TIMESTAMPTZ,
      closes_at    TIMESTAMPTZ,
      status       TEXT NOT NULL DEFAULT 'pending',
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      sent_at      TIMESTAMPTZ,
      note         TEXT
    );
    CREATE INDEX IF NOT EXISTS sponsor_followups_due_idx ON sponsor_followups (status, due_at);
    /* 'look' (about 3 hours after they go quiet) or 'next-day' (the sponsor
       decided the message belongs to the next day). followup.js. */
    ALTER TABLE sponsor_followups ADD COLUMN IF NOT EXISTS stage TEXT;
    /* Their time zone when it was planned, so the sweep can check the hour
       again when it actually runs (followup.js runSweep). */
    ALTER TABLE sponsor_followups ADD COLUMN IF NOT EXISTS zone TEXT;
  `);
  /* What Claude costs, per day, split by who it was for (spend.js). One row per
     day + who + what for + model, added to as calls finish. Totals only: no
     person, no message, nothing that could be read back as a conversation. */
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_spend (
      day                DATE NOT NULL,
      source             TEXT NOT NULL,
      kind               TEXT NOT NULL,
      model              TEXT NOT NULL,
      calls              INTEGER NOT NULL DEFAULT 0,
      input_tokens       BIGINT NOT NULL DEFAULT 0,
      cache_write_tokens BIGINT NOT NULL DEFAULT 0,
      cache_read_tokens  BIGINT NOT NULL DEFAULT 0,
      output_tokens      BIGINT NOT NULL DEFAULT 0,
      cost_usd           NUMERIC(14,6) NOT NULL DEFAULT 0,
      PRIMARY KEY (day, source, kind, model)
    );
  `);
  /* An append-only record of what people change about their own account.

     `profiles` only ever holds the current state, so a rename overwrites the old
     name and nothing anywhere knows it happened. A console line on Render is not
     a record either; it scrolls away. Support cannot answer "my sponsor's name
     changed and I didn't do it", nobody can see whether the picker is actually
     used, and a deactivation would leave no trace at all.

     Facts about the account only: what changed, from what, to what, when, and
     which door it came through. Never conversation content. */
  await pool.query(`
    CREATE TABLE IF NOT EXISTS account_events (
      id         BIGSERIAL PRIMARY KEY,
      user_id    TEXT NOT NULL,
      event      TEXT NOT NULL,
      detail     JSONB NOT NULL DEFAULT '{}',
      source     TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS account_events_user_idx ON account_events (user_id, id DESC);
    CREATE INDEX IF NOT EXISTS account_events_time_idx ON account_events (created_at DESC);
  `);
  /* Stripe webhook idempotency. Render's free tier sleeps, so the first delivery
     of an event can be slow enough that Stripe redelivers the SAME event while we
     boot, and we handle it twice. That double-posted the PAID alert — the one that
     @-mentions Mariam and Matt — on 29 Sep, 3 Oct and 5 Oct. One row per Stripe
     event id, written only AFTER the event is fully handled, so a failed event is
     never recorded and Stripe's retry still gets to deliver it. */
  await pool.query(`
    CREATE TABLE IF NOT EXISTS stripe_events (
      event_id   TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  /* One-time codes that bind a registration to the number a WhatsApp message
     genuinely arrives from. See createLinkCode. */
  await pool.query(`
    CREATE TABLE IF NOT EXISTS link_codes (
      code          TEXT PRIMARY KEY,
      user_id       TEXT NOT NULL,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at    TIMESTAMPTZ NOT NULL,
      used_at       TIMESTAMPTZ,
      used_by_phone TEXT
    );
    CREATE INDEX IF NOT EXISTS link_codes_user_idx ON link_codes (user_id);
  `);
  /* One end-of-week note per person per week. See weekly.js for why this is a
     row rather than a scheduled job.

     The UNIQUE below is the entire concurrency design. This backend is woken by
     four independent triggers that can all decide the same week is due at the
     same moment, and rather than coordinate them, the database is allowed to
     settle it: the second writer gets ON CONFLICT DO NOTHING, is told it wrote
     nothing, and therefore knows not to send a second WhatsApp message.

     summary is encrypted — it is derived from conversation content and deserves
     exactly what the messages themselves get. stats is not: it holds counts
     only, and leaving it readable means a broken or rotated key still lets
     somebody answer "did this week generate at all". delivered_at is separate
     from created_at so a crash between writing and sending loses neither. */
  await pool.query(`
    CREATE TABLE IF NOT EXISTS weekly_summaries (
      id           BIGSERIAL PRIMARY KEY,
      user_id      TEXT NOT NULL,
      week_start   DATE NOT NULL,
      week_end     DATE NOT NULL,
      summary      TEXT NOT NULL,
      stats        JSONB NOT NULL DEFAULT '{}',
      tone         TEXT,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      delivered_at TIMESTAMPTZ,
      delivery_note TEXT,
      UNIQUE (user_id, week_start)
    );
    CREATE INDEX IF NOT EXISTS weekly_user_idx ON weekly_summaries (user_id, week_start DESC);
  `);
  /* Deletion requests, and the only record that survives the deletion itself.

     purgeUserData clears account_events along with everything else, which is
     correct (it holds their history) but it means the request to be deleted is
     destroyed by the deletion. Without a row that outlives the purge we can
     show that somebody asked and nothing more: not that we finished, not when.
     That is the half of the audit trail a privacy policy actually rests on.

     So this table is deliberately NOT in purgeUserData. What makes that safe is
     that user_id is pseudonymised on completion (see markDeletionDone): the row
     keeps the two timestamps and the outcome, and stops holding the phone
     number that a wa-<E.164> id otherwise is. Somebody who later asks "did you
     delete me" can still be answered by hashing their id and looking, which is
     the only question this table needs to answer after the fact.

     No reason column on purpose. The reason someone gives lives in GHL, where
     it can be acted on and deleted with the contact. Copying it here would put
     recovery detail in a third place and outlive the deletion that was asked
     for.

     PRIMARY KEY on user_id is the concurrency design, same as weekly_summaries:
     two clicks on the button cannot open two windows or send two alerts. */
  await pool.query(`
    CREATE TABLE IF NOT EXISTS deletion_requests (
      user_id       TEXT PRIMARY KEY,
      requested_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      scheduled_for TIMESTAMPTZ NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending',
      started_at    TIMESTAMPTZ,
      completed_at  TIMESTAMPTZ,
      note          TEXT,
      source        TEXT
    );
    CREATE INDEX IF NOT EXISTS deletion_due_idx
      ON deletion_requests (scheduled_for) WHERE status = 'pending';
  `);
  /* What a person decided after checking a meeting somebody said did not work
     (see meeting-reviews.js). Keyed by the meeting's link on its listing; the
     latest row for a link is the one that counts. Never anything about who
     reported it. */
  await pool.query(`
    CREATE TABLE IF NOT EXISTS meeting_checks (
      id         BIGSERIAL PRIMARY KEY,
      link       TEXT NOT NULL,
      verdict    TEXT NOT NULL,
      new_link   TEXT,
      passcode   TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS meeting_checks_link_idx ON meeting_checks (link, id DESC);
  `);
  /* Where somebody is in the Twelve Steps (Mariam, 11 Nov 2026), written by
     the sponsor itself through the [[step: ...]] line, see steps.js. On the
     users row like the memory digest, because it is the same kind of thing: what
     the sponsor knows about this person. The programme and the step number are
     plain so they can be counted; where they are in the step and the piece of
     work are their own words about their own life, so they are encrypted like
     the messages they came from.

     step_events is one row each time somebody starts or finishes a step, which
     is what the North Star page counts. It holds no words at all. */
  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS step_program    TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS step_number     SMALLINT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS step_part       TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS step_work       TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS step_work_at    TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS step_since      TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS step_updated_at TIMESTAMPTZ;
    CREATE TABLE IF NOT EXISTS step_events (
      id      BIGSERIAL PRIMARY KEY,
      user_id TEXT NOT NULL,
      program TEXT,
      step    SMALLINT NOT NULL,
      kind    TEXT NOT NULL,
      at      TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS step_events_user_idx ON step_events (user_id);
    CREATE INDEX IF NOT EXISTS step_events_at_idx ON step_events (at);
    -- Our own cookie-free visit counter (visits.js). Totals per hour only:
    -- no IP, no cookie, no id, nothing that ties a row to a person.
    CREATE TABLE IF NOT EXISTS site_visits (
      hour     TIMESTAMPTZ NOT NULL,
      path     TEXT NOT NULL,
      source   TEXT NOT NULL DEFAULT '',
      campaign TEXT NOT NULL DEFAULT '',
      device   TEXT NOT NULL DEFAULT '',
      entries  INTEGER NOT NULL DEFAULT 0,
      views    INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (hour, path, source, campaign, device)
    );
  `);
  console.log('DB connected — users + activity_days tables ready.');
}

/* Resolve "how did this person find us" to ONE label the dashboard can group on.
   utm_source wins when the link was tagged; otherwise the referring domain is
   mapped to a familiar name; a real browser visit with neither is genuinely
   Direct. Anything with no browser at all (a WhatsApp arrival, an import) is
   Unknown — NOT Direct, which would silently claim credit we haven't earned. */
const REFERRER_NAMES = [
  [/(^|\.)google\./, 'Google'], [/(^|\.)(facebook|fb)\./, 'Facebook'],
  [/(^|\.)instagram\./, 'Instagram'], [/(^|\.)(twitter|x)\.com$/, 'X/Twitter'],
  [/(^|\.)t\.co$/, 'X/Twitter'], [/(^|\.)reddit\./, 'Reddit'],
  [/(^|\.)linkedin\./, 'LinkedIn'], [/(^|\.)bing\./, 'Bing'],
  [/(^|\.)duckduckgo\./, 'DuckDuckGo'], [/(^|\.)youtube\./, 'YouTube'],
  [/(^|\.)tiktok\./, 'TikTok'], [/(^|\.)chatgpt\.com$/, 'ChatGPT'],
  [/(^|\.)openai\./, 'ChatGPT'], [/(^|\.)perplexity\./, 'Perplexity'],
  [/(^|\.)claude\.ai$/, 'Claude'],
];
function resolveSource(a) {
  if (!a || typeof a !== 'object') return 'Unknown';
  const utm = String(a.utmSource || '').trim();
  if (utm) return utm.charAt(0).toUpperCase() + utm.slice(1);
  const ref = String(a.referrer || '').trim().toLowerCase();
  if (ref) {
    for (const [re, name] of REFERRER_NAMES) if (re.test(ref)) return name;
    return ref;
  }
  // A browser was here (we know the landing page) but nothing referred them.
  return a.landing ? 'Direct' : 'Unknown';
}

/* The same answer as resolveSource, said the way a person would say it. The
   label stays short because the dashboard groups on it; this is for the alert,
   where Matt reads one sign-up at a time and should not have to ask what
   "Direct" or "google.com" means (12 Nov 2026: he had to). */
const SEARCH_ENGINES = new Set(['Google', 'Bing', 'DuckDuckGo']);
const SOCIAL_SITES = new Set(['Facebook', 'Instagram', 'X/Twitter', 'Reddit', 'LinkedIn', 'YouTube', 'TikTok']);
const AI_ASSISTANTS = new Set(['ChatGPT', 'Perplexity', 'Claude']);
function sourcePhrase(a) {
  const label = resolveSource(a);
  if (a && String(a.utmSource || '').trim()) return `${label} (a link we tagged)`;
  if (label === 'Unknown') return 'Unknown (no website visit reached us)';
  /* A visit that names no source. Typing the address in is one way; the more
     common one is opening a link inside WhatsApp, a text or an email app,
     which arrive without saying where they came from. */
  if (label === 'Direct') return 'No source given: typed in, or a link opened from WhatsApp, a text or an email';
  if (SEARCH_ENGINES.has(label)) return `${label} search`;
  if (SOCIAL_SITES.has(label)) return `a link on ${label}`;
  if (AI_ASSISTANTS.has(label)) return `${label}, a link in one of its answers`;
  return `a link on ${label}`;
}

/* Which page somebody landed on, in words. The browser sends the path, and
   since 12 Nov 2026 the page's English og:title too (og:title because the
   language switcher translates <title> but leaves the meta tag alone). A blog
   post without a title, from before then, falls back to its address. */
const PAGE_NAMES = [
  [/^\/(index\.html)?$/, 'Homepage'],
  [/^\/ai-sponsor-registration\.html$/, 'Sign-up page'],
  [/^\/blog\/?(index\.html)?$/, 'Blog home'],
  [/^\/meetings\.html$/, 'Meetings page'],
  [/^\/privacy\.html$/, 'Privacy page'],
  [/^\/terms\.html$/, 'Terms page'],
];
function pageLabel(path, title) {
  const p = String(path || '').trim();
  if (!p) return null;
  for (const [re, name] of PAGE_NAMES) if (re.test(p)) return name;
  const post = p.match(/^\/blog\/([^/]+)\/?(index\.html)?$/);
  if (post) {
    const t = String(title || '').replace(/\s*\|\s*AI Sponsor\s*$/i, '').trim();
    if (t) return `Blog: ${t.slice(0, 100)}`;
    let slug = post[1];
    try { slug = decodeURIComponent(slug); } catch (e) { /* keep it raw */ }
    slug = slug.replace(/[-_]+/g, ' ').trim();
    return `Blog: ${slug.charAt(0).toUpperCase()}${slug.slice(1)}`;
  }
  return p.slice(0, 120);
}

// Called from /register (the only place that creates a user row).
async function upsertUser(u) {
  if (!enabled || !u || !u.userId) return;
  const a = u.attribution;
  await pool.query(
    `INSERT INTO users (user_id, name, email, phone, ghl_contact_id, sponsor_name,
                        sponsor_style, program, stage, access,
                        acquired_from, utm_source, utm_medium, utm_campaign, referrer,
                        beta_code, beta_expires_at, first_page)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
             NULLIF($16, ''),
             /* Stamped on the very first write too. Until 6 Nov only the
                ON CONFLICT branch stamped it, so somebody whose first
                registration was already Beta never got an end date at all
                (19 people). The code's own length wins, then six months. */
             CASE WHEN $10 = 'Beta'
                  THEN now() + COALESCE(make_interval(days => $17::int), interval '6 months') END,
             $18)
     ON CONFLICT (user_id) DO UPDATE SET
       acquired_from = COALESCE(users.acquired_from, EXCLUDED.acquired_from),
       utm_source    = COALESCE(NULLIF(users.utm_source, ''), EXCLUDED.utm_source),
       utm_medium    = COALESCE(NULLIF(users.utm_medium, ''), EXCLUDED.utm_medium),
       utm_campaign  = COALESCE(NULLIF(users.utm_campaign, ''), EXCLUDED.utm_campaign),
       referrer      = COALESCE(NULLIF(users.referrer, ''), EXCLUDED.referrer),
       first_page    = COALESCE(NULLIF(users.first_page, ''), EXCLUDED.first_page),
       name = COALESCE(NULLIF(EXCLUDED.name, ''), users.name),
       email = COALESCE(NULLIF(EXCLUDED.email, ''), users.email),
       phone = COALESCE(NULLIF(EXCLUDED.phone, ''), users.phone),
       ghl_contact_id = COALESCE(EXCLUDED.ghl_contact_id, users.ghl_contact_id),
       sponsor_name = COALESCE(NULLIF(EXCLUDED.sponsor_name, ''), users.sponsor_name),
       sponsor_style = COALESCE(NULLIF(EXCLUDED.sponsor_style, ''), users.sponsor_style),
       program = COALESCE(NULLIF(EXCLUDED.program, ''), users.program),
       stage = COALESCE(NULLIF(EXCLUDED.stage, ''), users.stage),
       access = COALESCE(NULLIF(EXCLUDED.access, ''), users.access),
       /* The code they joined with (AAFOUNDER, NAFOUNDER...). First one wins,
          so the group that brought somebody in is never overwritten. */
       beta_code = COALESCE(users.beta_code, EXCLUDED.beta_code),
       /* From the first moment they became Beta: the code's length (60 days
          for the founding-member codes), otherwise six months. COALESCE means
          a repeat registration cannot reset the clock, and EXCLUDED is only
          set for a Beta write, so a non-Beta write never stamps one. */
       beta_expires_at = COALESCE(users.beta_expires_at, EXCLUDED.beta_expires_at)`,
    [u.userId, u.name || '', u.email || '', u.phone || '', u.ghlContactId || null,
     u.sponsorName || '', u.sponsorStyle || '', u.program || '', u.stage || '',
     u.access || '',
     // Attribution is first-touch and immutable: only stamped when we have it,
     // and the COALESCE above never lets a later write overwrite it.
     a ? resolveSource(a) : null,
     (a && a.utmSource) || '', (a && a.utmMedium) || '',
     (a && a.utmCampaign) || '', (a && a.referrer) || '',
     u.betaCode || '',
     Number.isInteger(u.betaDays) && u.betaDays > 0 ? u.betaDays : null,
     (a && pageLabel(a.landing, a.title)) || null]
  );
}

/* Who is on free access and when it runs out. Read-only on purpose: this
   answers "who needs a decision and by when", it does not make one. */
async function betaAccessRoster() {
  if (!enabled) return [];
  const r = await pool.query(
    `SELECT ${PERSON_KEY} AS person,
            MIN(name)            FILTER (WHERE name <> '') AS name,
            MIN(beta_expires_at) AS expires_at,
            (MIN(beta_expires_at)::date - now()::date) AS days_left
       FROM users
      WHERE access = 'Beta'
      GROUP BY 1
      ORDER BY expires_at NULLS LAST`
  );
  return r.rows;
}

/* ─── Stripe linkage (written by the Stripe webhook) ────────────────────────── */

// Remember which Stripe customer/subscription a user is, so later events that
// only carry a customer id (invoice.payment_failed) can find their way home.
async function linkSubscription(userId, { customerId, subscriptionId }) {
  if (!enabled || !userId) return;
  await pool.query(
    `UPDATE users SET stripe_customer_id = COALESCE($2, stripe_customer_id),
                      stripe_subscription_id = COALESCE($3, stripe_subscription_id)
     WHERE user_id = $1`,
    [userId, customerId || null, subscriptionId || null]
  );
}

async function findByStripeCustomer(customerId) {
  if (!enabled || !customerId) return null;
  const r = await pool.query(`SELECT * FROM users WHERE stripe_customer_id = $1 LIMIT 1`, [customerId]);
  return r.rows[0] || null;
}

/* One person's own numbers, for the overview on their settings page.

   Deliberately separate from getMetrics(), which answers "how is the product
   doing" for the team. This answers "how am I doing" for the person, and it is
   the only place their own figures are ever assembled. Counts only: no message
   content leaves the database here either. */
async function getPersonStats(userId) {
  if (!enabled || !userId) return null;
  const [msgs, days, user] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int n FROM messages WHERE user_id = $1`, [userId]),
    pool.query(
      `SELECT COUNT(*)::int AS active_days,
              MAX(day)::text AS last_day,
              COALESCE(SUM(messages), 0)::int AS counted_messages
         FROM activity_days WHERE user_id = $1`, [userId]),
    pool.query(`SELECT signup_date, last_active FROM users WHERE user_id = $1`, [userId]),
  ]);
  const u = user.rows[0] || {};
  const since = u.signup_date ? new Date(u.signup_date) : null;
  return {
    // Day 1 is the day they joined, not day 0.
    daysHere: since ? Math.max(1, Math.floor((Date.now() - since.getTime()) / 86400000) + 1) : null,
    joined: since ? since.toISOString().slice(0, 10) : null,
    messages: msgs.rows[0].n,
    activeDays: days.rows[0].active_days,
    lastActive: days.rows[0].last_day || (u.last_active ? new Date(u.last_active).toISOString().slice(0,10) : null),
  };
}

/* Wipe the conversation and start clean, keeping the account.

   The rolling memory digest goes with it. Leaving it would mean the sponsor
   "starting over" while still recalling everything that was said, which is
   worse than not offering the option at all: someone asking for a clean slate
   is usually asking to not be reminded.

   The weekly reviews go too, by exactly the same argument. They are written
   accounts of the conversation being erased, and leaving them would mean
   somebody who asked for a clean slate opens their dashboard to find last week
   narrated back at them in their sponsor's voice. That is the precise thing
   they just asked not to happen.

   Returns how many messages were removed, so it can be recorded and shown. */
async function clearConversation(userId) {
  if (!enabled || !userId) return 0;
  const r = await pool.query('DELETE FROM messages WHERE user_id = $1', [userId]);
  await pool.query('DELETE FROM weekly_summaries WHERE user_id = $1', [userId]);
  /* The step record goes too. "Have you forget everything and begin again"
     is one of the things a start-over is for, and a sponsor that wiped the
     conversation but still knew they were halfway through step four would be
     remembering exactly what they asked it to let go of. */
  await pool.query('DELETE FROM step_events WHERE user_id = $1', [userId]);
  // A planned first message about the conversation they just wiped would bring it straight back.
  await pool.query('DELETE FROM sponsor_followups WHERE user_id = $1', [userId]);
  await pool.query(
    `UPDATE users SET memory_digest = NULL, memory_digest_upto = 0,
            step_program = NULL, step_number = NULL, step_part = NULL, step_work = NULL,
            step_work_at = NULL, step_since = NULL, step_updated_at = NULL
      WHERE user_id = $1`,
    [userId]
  );
  return r.rowCount || 0;
}

/* Remove one key from a profile.

   saveProfile merges, so it can set a field but never unset one: writing '' or
   null just gets stripped as empty and the old value survives. A one-shot flag
   like programChangedFrom needs actually deleting, or the sponsor would bring
   the change up in every message forever. */
async function clearProfileField(userId, key) {
  if (!enabled || !userId || !key) return;
  await pool.query(
    `UPDATE profiles SET profile = profile - $2, updated_at = now() WHERE user_id = $1`,
    [userId, key]
  );
}

/* ─── Deleting someone, properly ─────────────────────────────────────────────
   Every user-scoped table, in one transaction, so a failure halfway cannot
   leave somebody half-deleted.

   The list below is the whole point of this comment. When this was written the
   product had four user-scoped tables; it now has eight, and the four added
   since (sponsor_tokens, link_codes, account_events, weekly_summaries) all hold
   something real. A surviving sponsor_token still opens their settings page.
   account_events still holds their sponsor's name and every voice they picked.
   A surviving weekly_summaries row is the worst of them: it is an LLM's written
   account of what somebody said in the week they asked us to forget. If you add
   another table keyed on user_id, add it here in the same commit. */
async function purgeUserData(userId) {
  if (!enabled || !userId) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM messages WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM weekly_summaries WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM profiles WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM activity_days WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM sponsor_tokens WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM link_codes WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM account_events WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM outbound_messages WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM settings_opens WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM step_events WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM sponsor_followups WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM users WHERE user_id = $1', [userId]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/* ── The deletion queue ──────────────────────────────────────────────────────
   A request does not delete anything. It opens a window, and the sweep in
   deletion.js closes it. See the table comment in init() for why the row
   outlives the person it was about.

   The window exists for one reason and it is not caution: people ask for this
   in a bad moment. On a recovery product somebody wiping everything at 2am and
   wanting it back on Thursday is a normal week, not an edge case. */
async function requestDeletion(userId, { graceDays = 7, source = null } = {}) {
  if (!enabled || !userId) return null;
  /* DO UPDATE rather than DO NOTHING, but only out of a finished state. A
     second click while one is already pending must not slide the date; a fresh
     request after they changed their mind, or after one stopped for review,
     must open a new window. */
  const r = await pool.query(
    `INSERT INTO deletion_requests (user_id, scheduled_for, source)
     VALUES ($1, now() + ($2 || ' days')::interval, $3)
     ON CONFLICT (user_id) DO UPDATE
       SET requested_at = now(), scheduled_for = EXCLUDED.scheduled_for,
           status = 'pending', started_at = NULL, completed_at = NULL,
           note = NULL, source = EXCLUDED.source
       WHERE deletion_requests.status IN ('cancelled', 'stopped')
     RETURNING user_id, requested_at, scheduled_for, status`,
    [userId, String(graceDays), source]
  );
  if (r.rows[0]) return { ...r.rows[0], opened: true };
  // No row back means one is already pending, or already completed.
  const existing = await getDeletionRequest(userId);
  return existing ? { ...existing, opened: false } : null;
}

async function getDeletionRequest(userId) {
  if (!enabled || !userId) return null;
  const r = await pool.query(
    `SELECT user_id, requested_at, scheduled_for, status, completed_at, note
       FROM deletion_requests WHERE user_id = $1`,
    [userId]
  );
  return r.rows[0] || null;
}

async function cancelDeletion(userId) {
  if (!enabled || !userId) return false;
  const r = await pool.query(
    `UPDATE deletion_requests SET status = 'cancelled', completed_at = now()
      WHERE user_id = $1 AND status = 'pending'`,
    [userId]
  );
  return r.rowCount > 0;
}

/* Claims one due row at a time. FOR UPDATE SKIP LOCKED so two triggers waking
   the instance together cannot both take the same person, which on this table
   would mean running an irreversible purge twice. */
async function claimDueDeletion() {
  if (!enabled) return null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `SELECT user_id, requested_at, scheduled_for FROM deletion_requests
        WHERE status = 'pending' AND scheduled_for <= now()
        ORDER BY scheduled_for
        LIMIT 1 FOR UPDATE SKIP LOCKED`
    );
    if (!r.rows[0]) { await client.query('COMMIT'); return null; }
    await client.query(
      `UPDATE deletion_requests SET status = 'running', started_at = now()
        WHERE user_id = $1`,
      [r.rows[0].user_id]
    );
    await client.query('COMMIT');
    return r.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/* Closes the row. On a completed deletion the id is replaced by a one-way hash
   so the proof survives without the phone number inside a wa-<E.164> id.
   Anything that did not complete keeps its real id, because a human has to be
   able to find it and finish the job. */
async function markDeletionDone(userId, status, note = null) {
  if (!enabled || !userId) return;
  const finalId = status === 'completed' ? pseudonymise(userId) : userId;
  await pool.query(
    `UPDATE deletion_requests
        SET status = $2, completed_at = now(), note = $3, user_id = $4
      WHERE user_id = $1`,
    [userId, status, note, finalId]
  );
}

function pseudonymise(userId) {
  const salt = process.env.FIELD_ENCRYPTION_KEY || '';
  const h = require('crypto').createHash('sha256').update(salt + userId).digest('hex');
  return `deleted-${h.slice(0, 32)}`;
}

/* Anything left mid-flight when the instance died. 'running' is only ever set
   inside claimDueDeletion, so a row still in it after the instance restarted
   was interrupted, not in progress. Put it back rather than leave it stuck. */
async function releaseStaleDeletions(olderThanMinutes = 30) {
  if (!enabled) return 0;
  const r = await pool.query(
    `UPDATE deletion_requests SET status = 'pending', started_at = NULL
      WHERE status = 'running'
        AND (started_at IS NULL OR started_at < now() - ($1 || ' minutes')::interval)`,
    [String(olderThanMinutes)]
  );
  return r.rowCount;
}

/* Retention: accounts nobody has touched for the window, that still hold raw
   messages. The Privacy Policy commits to this in writing, so it has to be a
   thing the code actually does rather than a thing we mean to do.

   Deliberately NOT the same as deleting somebody. The policy draws the line at
   the verbatim conversation: raw messages go, the rolling digest on users
   stays, so a person who comes back after a year is still recognised instead of
   meeting a stranger. Their profile, streak and account survive too.

   last_active IS NOT NULL because somebody who never spoke has nothing to purge
   and should not be counted as aged out. */
async function retentionCandidates({ months = 12, limit = 5 } = {}) {
  if (!enabled) return [];
  const r = await pool.query(
    `SELECT u.user_id, u.last_active
       FROM users u
      WHERE u.last_active IS NOT NULL
        AND u.last_active < now() - ($1 || ' months')::interval
        AND EXISTS (SELECT 1 FROM messages m WHERE m.user_id = u.user_id)
        AND NOT EXISTS (SELECT 1 FROM deletion_requests d
                         WHERE d.user_id = u.user_id AND d.status IN ('pending','running'))
      ORDER BY u.last_active
      LIMIT $2`,
    [String(months), limit]
  );
  return r.rows;
}

/* The verbatim conversation and the week notes derived from it. Everything that
   makes the person recognisable is left alone on purpose: the users row, the
   digest it carries, the profile and the activity days.

   Returns how many rows went, so the caller can record a real number rather
   than "done". */
async function purgeMessagesOnly(userId) {
  if (!enabled || !userId) return { messages: 0, weeklies: 0 };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const m = await client.query('DELETE FROM messages WHERE user_id = $1', [userId]);
    const w = await client.query('DELETE FROM weekly_summaries WHERE user_id = $1', [userId]);
    await client.query('COMMIT');
    return { messages: m.rowCount, weeklies: w.rowCount };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/* Who has gone quiet, and who we have already left alone.

   Every clause here exists to stop this pestering somebody. In order:

   - BETWEEN 5 and 14 days. Someone at 40 days has not gone quiet, they have
     gone, and a chirpy "how are you" six weeks later is worse than silence.
   - No check-in since their LAST message. This one clause does two jobs: it
     stops a second message on day 6, and it means somebody who ignored the
     first check-in never gets another. Not replying is an answer.
   - None in 30 days at all, so a person who dips in and out is not checked on
     every fortnight.
   - Not mid-deletion. Somebody leaving should not be asked how they are.
   - They have actually talked before. Never messaging is a different problem
     and a warm check-in is the wrong tool for it.

   usual_hour is the hour of day THEY normally write, so the message does not
   arrive at four in the morning. We hold no timezone for anyone, and their own
   history is a better guess than ours. */
/* excludeUsNumbers: the check-in is a nudge, which Meta counts as MARKETING in
   every language, and WhatsApp does not deliver MARKETING templates to US
   numbers. Filtered here rather than skipped in the loop, because the loop only
   takes a few people per run and a queue head of US numbers would starve
   everyone behind it. All +1 numbers, since telling the US apart from Canada
   and the Caribbean needs area codes, and missing a Canadian is the safer
   mistake than messaging into nothing. */
/* optedInOnly: Mariam, Sep 17, check-ins are on request. Only people whose
   profile says checkinOptIn true, which is written to every identity. */
async function quietCheckinCandidates({ quietDays = 5, giveUpDays = 14, cooloffDays = 30, limit = 5, excludeUsNumbers = false, optedInOnly = false } = {}) {
  if (!enabled) return [];
  const r = await pool.query(
    `SELECT u.user_id, u.name, u.last_active,
            (SELECT EXTRACT(HOUR FROM m2.created_at)::int
               FROM messages m2 WHERE m2.user_id = u.user_id
              GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1) AS usual_hour
       FROM users u
      WHERE u.user_id LIKE 'wa-%'
        AND u.last_active IS NOT NULL
        AND u.last_active <  now() - ($1 || ' days')::interval
        AND u.last_active >  now() - ($2 || ' days')::interval
        AND EXISTS (SELECT 1 FROM messages m WHERE m.user_id = u.user_id)
        AND NOT EXISTS (SELECT 1 FROM deletion_requests d
                         WHERE d.user_id = u.user_id AND d.status IN ('pending','running'))
        AND NOT EXISTS (SELECT 1 FROM account_events e
                         WHERE e.user_id = u.user_id AND e.event = 'quiet_checkin'
                           AND e.created_at > u.last_active)
        AND NOT EXISTS (SELECT 1 FROM account_events e
                         WHERE e.user_id = u.user_id AND e.event = 'quiet_checkin'
                           AND e.created_at > now() - ($3 || ' days')::interval)
        AND ($5::boolean IS NOT TRUE OR u.user_id NOT LIKE 'wa-+1%')
        AND ($6::boolean IS NOT TRUE OR EXISTS (
              SELECT 1 FROM profiles pr
               WHERE pr.user_id = u.user_id AND (pr.profile->>'checkinOptIn') = 'true'))
      ORDER BY u.last_active
      LIMIT $4`,
    [String(quietDays), String(giveUpDays), String(cooloffDays), limit, !!excludeUsNumbers, !!optedInOnly]
  );
  return r.rows;
}

/* Every identity belonging to the same person.

   One human is routinely two rows now: reg-<uuid> from the website and
   wa-<E.164> from WhatsApp, because registration mirrors the profile onto the
   phone key so their sponsor knows them. When the deletion path was written
   those two were unlinked and deleting one was all anyone could do. Today it
   would delete half of somebody and leave the other half holding their name,
   their programme and their reason for coming, which is not what "delete my
   data" means to the person asking.

   Matched on email and phone both, because this is the opposite situation to
   findPersonId: there the risk was a typo pulling in a stranger, here the risk
   is leaving part of someone behind. Callers must still confirm identity before
   asking for this. */
async function findAllIdentities(userId) {
  if (!enabled || !userId) return userId ? [userId] : [];
  const seed = await pool.query(`SELECT email, phone FROM users WHERE user_id = $1`, [userId]);
  const s = seed.rows[0];
  if (!s) return [userId];
  const email = (s.email || '').trim();
  const phone = (s.phone || '').trim();
  if (!email && !phone) return [userId];
  const r = await pool.query(
    `SELECT user_id FROM users
      WHERE ($1 <> '' AND LOWER(email) = LOWER($1))
         OR ($2 <> '' AND phone = $2)`,
    [email, phone]
  );
  const ids = r.rows.map((x) => x.user_id);
  if (!ids.includes(userId)) ids.push(userId);
  return ids;
}

/* ─── Proving a phone number really belongs to them ─────────────────────────
   A number typed into a form is a claim. The number a WhatsApp message arrives
   from is a fact: Twilio reports the real sender, and nobody can forge it by
   mistyping a digit.

   So the code travels OUTWARD. It is generated at the end of registration,
   carried in the prefilled message on the wa.me link, and comes back to us on
   their first message. Claiming it binds that registration to the number the
   message actually came from, whatever they typed earlier.

   Sending a code TO the number was the obvious design and does not work here:
   WhatsApp cannot message anyone cold without an approved template, and the
   sponsor's own number has a REJECTED A2P campaign, so a US verification SMS
   from it would be filtered. The only SMS-capable number is a different one
   entirely, which would deliver a code from a stranger.

   Ambiguous characters left out so nobody has to squint at O against 0. */
const LINK_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const LINK_CODE_HOURS = 72;

async function createLinkCode(userId) {
  if (!enabled || !userId) return null;
  const bytes = require('crypto').randomBytes(6);
  const code = [...bytes].map((b) => LINK_CODE_ALPHABET[b % LINK_CODE_ALPHABET.length]).join('');
  await pool.query(
    `INSERT INTO link_codes (code, user_id, expires_at)
     VALUES ($1, $2, now() + ($3 || ' hours')::interval)`,
    [code, userId, String(LINK_CODE_HOURS)]
  );
  return code;
}

/* Single use, and the claim is the write: an UPDATE with used_at IS NULL in the
   WHERE means two messages arriving at once cannot both claim the same code. */
async function claimLinkCode(code, phone) {
  if (!enabled || !code || !phone) return null;
  const r = await pool.query(
    `UPDATE link_codes SET used_at = now(), used_by_phone = $2
      WHERE code = $1 AND used_at IS NULL AND expires_at > now()
      RETURNING user_id`,
    [String(code).toUpperCase(), phone]
  );
  return r.rows[0] ? r.rows[0].user_id : null;
}

/* ─── Account change log ────────────────────────────────────────────────────
   Append-only. Written whenever someone changes something about their own
   account, so the change survives beyond a log line and can be answered for
   later. Fire-and-forget at every call site: failing to record a rename must
   never be the reason the rename itself fails. */
async function recordEvent(userId, event, detail, source) {
  if (!enabled || !userId || !event) return;
  await pool.query(
    `INSERT INTO account_events (user_id, event, detail, source)
     VALUES ($1, $2, $3::jsonb, $4)`,
    [userId, event, JSON.stringify(detail || {}), source || null]
  );
}

/* Has this person had this event at all. Used for one-time things like the
   privacy notice, where the question is "were they told", not "how often". */
async function hasEvent(userId, event) {
  if (!enabled || !userId || !event) return false;
  const r = await pool.query(
    'SELECT 1 FROM account_events WHERE user_id = $1 AND event = $2 LIMIT 1',
    [userId, event]
  );
  return r.rowCount > 0;
}

/* Stripe webhook idempotency, keyed on the event id Stripe sends. A duplicate
   delivery (see the stripe_events table note) must not re-run the handler, or it
   re-posts the money alert. Both calls fail OPEN: if the DB is unreachable we
   would rather process an event (and risk the old double) than silently drop a
   real payment by reading a failed query as "already seen". */
async function stripeEventProcessed(eventId) {
  if (!enabled || !eventId) return false;
  try {
    const r = await pool.query('SELECT 1 FROM stripe_events WHERE event_id = $1 LIMIT 1', [eventId]);
    return r.rowCount > 0;
  } catch (e) {
    console.error('[DB] stripeEventProcessed failed, processing anyway:', e.message);
    return false;
  }
}

async function markStripeEventProcessed(eventId) {
  if (!enabled || !eventId) return;
  try {
    await pool.query(
      'INSERT INTO stripe_events (event_id) VALUES ($1) ON CONFLICT (event_id) DO NOTHING',
      [eventId]
    );
  } catch (e) {
    console.error('[DB] markStripeEventProcessed failed:', e.message);
  }
}

async function getEvents(userId, limit = 50) {
  if (!enabled || !userId) return [];
  const r = await pool.query(
    `SELECT event, detail, source, created_at FROM account_events
      WHERE user_id = $1 ORDER BY id DESC LIMIT $2`,
    [userId, limit]
  );
  return r.rows;
}

/* ── Signals the status page reads to see trouble COMING ─────────────────────
   Everything else it checks answers "is this broken right now". These answer
   "is something about to hurt somebody", which is a different and more useful
   question. */

/* When did a real person last say anything to us, and how busy is normal.

   ⭐ THE OUTAGE NO REACHABILITY CHECK CAN SEE. If the Meta webhook is
   unsubscribed, the number deregistered, or the app's permissions lapse, every
   single check still passes: the token is valid, the site loads, the model
   replies. Nothing is broken from where we are standing. Messages simply stop
   arriving, and the first sign is a person saying "I texted and got nothing".
   Silence is the only symptom, so silence has to be something we measure. */
async function inboundSilence() {
  if (!enabled) throw new Error('DATABASE_URL not set');
  const r = await pool.query(`
    SELECT
      (SELECT MAX(created_at) FROM messages WHERE role = 'user') AS last_at,
      (SELECT COUNT(*)::int FROM messages
        WHERE role = 'user' AND created_at > now() - interval '7 days') AS week,
      (SELECT COUNT(*)::int FROM messages
        WHERE role = 'user' AND created_at > now() - interval '24 hours') AS today
  `);
  const row = r.rows[0] || {};
  return {
    lastAt: row.last_at || null,
    perDay: Number(row.week || 0) / 7,
    today: Number(row.today || 0),
    hoursQuiet: row.last_at ? (Date.now() - new Date(row.last_at).getTime()) / 36e5 : null,
  };
}

/* Who loses access soon. beta_expires_at is stamped six months out and is
   enforced by access.js, so these are real people who will be shut out on a
   date we already know. Nobody should find out by being locked out.

   Split in two (Mariam, 19 Dec 2026: "when someone is beta for real or other
   programme person coming from meetings"): real beta members, and people who
   joined with a timed group code (AAFOUNDER, NAFOUNDER: beta_codes.days set)
   from the meetings outreach. Both are stored as access 'Beta', which is why
   the 18 Jan AAFOUNDER date first read like a beta member's. A person counts
   once, in the group-code half if any of their rows used such a code. */
async function accessExpiringSoon(days = 30) {
  if (!enabled) throw new Error('DATABASE_URL not set');
  const r = await pool.query(`
    WITH people AS (
      SELECT ${PERSON_KEY.replace(/\b(email|phone|user_id)\b/g, 'u.$1')} AS person,
             BOOL_OR(b.days IS NOT NULL) AS group_code,
             MAX(b.days) AS code_days,
             MIN(u.beta_expires_at) AS first_at
        FROM users u
        LEFT JOIN beta_codes b ON b.code = u.beta_code
       WHERE u.beta_expires_at IS NOT NULL
         AND u.beta_expires_at > now()
         AND u.beta_expires_at < now() + ($1 || ' days')::interval
       GROUP BY 1)
    SELECT group_code, COUNT(*)::int AS n, MIN(first_at) AS first_at, MAX(code_days) AS code_days
      FROM people GROUP BY group_code`,
    [String(Math.max(1, Number(days) || 30))]
  );
  const part = (isCode) => {
    const row = r.rows.find((x) => !!x.group_code === isCode) || {};
    return { n: Number(row.n || 0), firstAt: row.first_at || null, codeDays: row.code_days ? Number(row.code_days) : null };
  };
  const beta = part(false);
  const codes = part(true);
  const firsts = [beta.firstAt, codes.firstAt].filter(Boolean).map((d) => new Date(d)).sort((a, b) => a - b);
  return { soon: beta.n + codes.n, firstAt: firsts[0] || null, beta, codes };
}

/* Is the database actually answering, and how fast. Used by the status page.

   A real round trip rather than a look at the pool's own opinion of itself: a
   pool can hold a connection it believes is fine to a database that has stopped
   answering, and "the client object exists" is not the question anyone is
   asking when they open a status page. */
async function ping() {
  if (!enabled) throw new Error('DATABASE_URL not set');
  const started = Date.now();
  await pool.query('SELECT 1');
  return Date.now() - started;
}

/* The emoji somebody has recently put ON the sponsor's messages.

   Reactions are stored as events, never as message turns, because a reaction is
   not something the person said (see the long note in whatsapp.js). This reads
   them back so the sponsor can know a thumbs up or a thumbs down happened
   without it ever becoming a turn in the conversation.

   DELIBERATELY TIME-BOXED. A thumbs up from last Tuesday is not context for
   this reply, it is archaeology, and handing it over would have the sponsor
   responding to something that finished days ago.

   A reaction that was REMOVED is dropped here. Taking a heart back off is worth
   recording, and it is not worth acting on: nobody wants their sponsor reading
   into a tap they undid. */
async function recentReactions(userId, withinMinutes = 180, limit = 5) {
  if (!enabled || !userId) return [];
  const r = await pool.query(
    `SELECT detail, created_at FROM account_events
      WHERE user_id = $1 AND event = 'reaction_received'
        AND created_at > now() - ($2 || ' minutes')::interval
      ORDER BY id DESC LIMIT $3`,
    [userId, String(Math.max(1, Number(withinMinutes) || 180)), limit]
  );
  return r.rows
    .map((row) => ({
      emoji: (row.detail && row.detail.emoji) || '',
      removed: !!(row.detail && row.detail.removed),
      at: row.created_at,
    }))
    .filter((x) => x.emoji && !x.removed);
}

/* Has this person been here before?

   The browser mints a fresh reg-<uuid> on every visit, so a returning person
   arrives looking brand new even when the email is character-for-character the
   same. That is how Matt ended up as three separate users with his history and
   profile split across them.

   Matches on email ONLY, deliberately. Matching on phone as well seemed helpful
   and was dangerous: nobody verifies a typed number, so one wrong digit landed
   the person on a stranger's row and they would have carried on writing into
   that stranger's account. Email at least belongs to whoever is sitting there,
   and a typo'd one simply creates a new person rather than hijacking an
   existing one. Caught by the wrong-number test, not by reasoning.

   Preference order when several rows match: a reg- row first, because that is
   the identity the website's own chat runs on, then the oldest, because that is
   where the longest history lives. Returns null for genuinely new people. */
async function findPersonId({ email }) {
  if (!enabled) return null;
  const e = (email || '').trim();
  if (!e) return null;
  const r = await pool.query(
    `SELECT user_id FROM users
      WHERE LOWER(email) = LOWER($1)
      ORDER BY (user_id LIKE 'reg-%') DESC, signup_date ASC
      LIMIT 1`,
    [e]
  );
  return r.rows[0] ? r.rows[0].user_id : null;
}

/* Every row with this email or this phone number (digits only, so "+1 267"
   and "+1267" are one number). freetrial.js asks who had a plan before. */
async function findByEmailOrPhone(email, phoneDigits) {
  if (!enabled || (!email && !phoneDigits)) return [];
  const r = await pool.query(
    `SELECT user_id, email, phone, access, stripe_subscription_id FROM users
      WHERE ($1 <> '' AND LOWER(TRIM(email)) = $1)
         OR ($2 <> '' AND regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') = $2)`,
    [String(email || '').trim().toLowerCase(), String(phoneDigits || '')]
  );
  return r.rows;
}

async function getUser(userId) {
  if (!enabled || !userId) return null;
  const r = await pool.query(`SELECT * FROM users WHERE user_id = $1`, [userId]);
  return r.rows[0] || null;
}

async function setAccess(userId, access) {
  if (!enabled || !userId) return;
  await pool.query(`UPDATE users SET access = $2 WHERE user_id = $1`, [userId, access]);
}

/* Every OTHER row of the same person that still says Paid. Registration
   mirrors people onto a reg- and a wa- row, and a cancel only ever changed the
   one Stripe pointed at, so the WhatsApp row went on saying Paid: on 23 Dec
   2026 the North Star's "Paying" row said 9 when Stripe had 5, the 4 extra
   all cancelled. Only Paid rows move, so a Beta row is never touched. */
async function setPersonAccessFromPaid(userId, access) {
  if (!enabled || !userId) return 0;
  const r = await pool.query(
    `UPDATE users SET access = $2
      WHERE access = 'Paid' AND user_id <> $1
        AND ${PERSON_KEY} = (SELECT ${PERSON_KEY} FROM users WHERE user_id = $1)`,
    [userId, access]);
  return r.rowCount || 0;
}

// Called on every chat message — one row per user per day, message count bumped.
// Records activity for ANY session id (registered or anonymous); metrics join
// against users for registered-only stats.
async function recordActivity(userId) {
  if (!enabled || !userId) return;
  await pool.query(
    `INSERT INTO activity_days (user_id, day, messages) VALUES ($1, CURRENT_DATE, 1)
     ON CONFLICT (user_id, day) DO UPDATE SET messages = activity_days.messages + 1`,
    [userId]
  );
  await pool.query(
    `UPDATE users SET last_active = now() WHERE user_id = $1`,
    [userId]
  );
}

// Save the onboarding profile. Merges: existing keys survive unless the incoming
// profile has a non-empty value for them (the standalone chat sends a slimmer
// profile than registration — it must never erase goals/whatBroughtYouHere).
async function saveProfile(userId, profile) {
  if (!enabled || !userId) return;
  const clean = {};
  Object.entries(profile || {}).forEach(([k, v]) => {
    const empty = v == null || v === '' || (Array.isArray(v) && v.length === 0);
    if (!empty) clean[k] = v;
  });
  await pool.query(
    `INSERT INTO profiles (user_id, profile) VALUES ($1, $2::jsonb)
     ON CONFLICT (user_id) DO UPDATE SET
       profile = profiles.profile || EXCLUDED.profile,
       updated_at = now()`,
    [userId, JSON.stringify(clean)]
  );
}

async function getProfile(userId) {
  if (!enabled || !userId) return null;
  const r = await pool.query(`SELECT profile FROM profiles WHERE user_id = $1`, [userId]);
  return r.rows[0] ? r.rows[0].profile : null;
}

/* ─── "Change your sponsor" links ───────────────────────────────────────────
   One live token per person, reused until it expires, so the sponsor can hand
   out the same link twice without collecting tokens. 30 days is long enough
   that a link found later still works, short enough that an old one in someone
   else's chat history stops being usable. Worst case if a link does leak is a
   renamed sponsor: no account access, no personal data, nothing to read. */
const SETTINGS_TOKEN_DAYS = 30;

async function getOrCreateSettingsToken(userId) {
  if (!enabled || !userId) return null;
  const existing = await pool.query(
    `SELECT token FROM sponsor_tokens WHERE user_id = $1 AND expires_at > now()
     ORDER BY expires_at DESC LIMIT 1`,
    [userId]
  );
  if (existing.rows[0]) return existing.rows[0].token;

  const token = require('crypto').randomBytes(24).toString('base64url');
  await pool.query(
    `INSERT INTO sponsor_tokens (token, user_id, expires_at)
     VALUES ($1, $2, now() + ($3 || ' days')::interval)`,
    [token, userId, String(SETTINGS_TOKEN_DAYS)]
  );
  return token;
}

async function resolveSettingsToken(token) {
  if (!enabled || !token) return null;
  const r = await pool.query(
    `SELECT user_id FROM sponsor_tokens WHERE token = $1 AND expires_at > now()`,
    [token]
  );
  return r.rows[0] ? r.rows[0].user_id : null;
}

/* ─── Delivery receipts and page opens ───────────────────────────────────────
   See the comment on the two tables in init(). */

/* Called the moment Meta accepts a send. Idempotent: a retry that produces the
   same message id must not raise or overwrite what a status callback already
   wrote. */
/* ── The sponsor texting first (followup.js) ──────────────────────────────── */
/* Every message they send replaces the plan: a newer conversation is what a
   first message should be about, and a person who is still talking needs no
   follow-up at all. dueAt null means there is no good moment inside their
   24-hour window, so nothing is planned. */
async function planFollowup(userId, lastUserAt, dueAt, closesAt, zone = null) {
  if (!enabled || !userId || !lastUserAt) return;
  /* Only ever replaced by a NEWER message: two replies close together plan in
     whatever order their writes land, and the older one must not win (27 Nov
     review). */
  await pool.query(
    `INSERT INTO sponsor_followups (user_id, last_user_at, due_at, closes_at, status, updated_at, sent_at, note, stage, zone)
     VALUES ($1, $2, $3, $4, $5, now(), NULL, NULL, 'look', $6)
     ON CONFLICT (user_id) DO UPDATE SET last_user_at = EXCLUDED.last_user_at, due_at = EXCLUDED.due_at,
       closes_at = EXCLUDED.closes_at, status = EXCLUDED.status, updated_at = now(), sent_at = NULL, note = NULL,
       stage = 'look', zone = EXCLUDED.zone
     WHERE sponsor_followups.last_user_at <= EXCLUDED.last_user_at`,
    [userId, lastUserAt, dueAt || null, closesAt || null, dueAt ? 'pending' : 'none', zone || null]
  );
}

/* Claimed, not just read: two sweeps at once (a deploy overlapping, two
   triggers) must never both write to the same person. A row left 'writing'
   by a crash is closed as failed after half an hour rather than retried,
   because the message may already have gone. */
async function claimDueFollowups(limit = 10) {
  if (!enabled) return [];
  await pool.query(
    `UPDATE sponsor_followups SET status = 'failed', note = 'stuck while writing', updated_at = now()
      WHERE status = 'writing' AND updated_at < now() - interval '30 minutes'`
  );
  await pool.query(
    `UPDATE sponsor_followups SET status = 'expired', updated_at = now()
      WHERE status = 'pending' AND closes_at <= now() + interval '20 minutes'`
  );
  const r = await pool.query(
    `UPDATE sponsor_followups SET status = 'writing', updated_at = now()
      WHERE user_id IN (
        SELECT user_id FROM sponsor_followups
         WHERE status = 'pending' AND due_at <= now() AND closes_at > now() + interval '20 minutes'
         ORDER BY due_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING user_id, last_user_at, due_at, closes_at, stage, zone`,
    [limit]
  );
  return r.rows;
}

/* The sponsor decided the message belongs to the next day: back in the queue
   for one more look then. Only a row this sweep is holding, so a message they
   sent in the meantime (which rewrote the row) is never overwritten. */
async function rescheduleFollowup(userId, dueAt, stage = 'next-day') {
  if (!enabled || !userId || !dueAt) return;
  await pool.query(
    `UPDATE sponsor_followups SET status = 'pending', due_at = $2, stage = $3, updated_at = now()
      WHERE user_id = $1 AND status = 'writing'`,
    [userId, dueAt, stage === 'look' ? 'look' : 'next-day']
  );
}

/* Only the row the sweep claimed: if they wrote meanwhile, their message has
   already rewritten it as a fresh plan, and that plan must stand. */
async function finishFollowup(userId, status, note = null) {
  if (!enabled || !userId) return;
  await pool.query(
    `UPDATE sponsor_followups SET status = $2, note = $3, updated_at = now(),
            sent_at = CASE WHEN $2 = 'sent' THEN now() ELSE sent_at END
      WHERE user_id = $1 AND status = 'writing'`,
    [userId, status, note ? String(note).slice(0, 200) : null]
  );
}

/* What the sweep checks before writing to anyone. */
async function followupGuards(userId) {
  if (!enabled || !userId) return null;
  const r = await pool.query(
    `SELECT
       (SELECT max(created_at) FROM messages WHERE user_id = $1 AND role = 'user') AS last_user_at,
       (SELECT max(sent_at) FROM outbound_messages WHERE user_id = $1 AND kind = 'followup') AS last_followup_at,
       (SELECT max(sent_at) FROM outbound_messages WHERE user_id = $1) AS last_outbound_at,
       EXISTS (SELECT 1 FROM deletion_requests WHERE user_id = $1 AND status IN ('pending','running')) AS deletion_pending`,
    [userId]
  );
  return r.rows[0] || null;
}

async function recordOutbound(userId, wamid, kind, via) {
  if (!enabled || !userId || !wamid || !kind) return;
  await pool.query(
    `INSERT INTO outbound_messages (wamid, user_id, kind, via)
     VALUES ($1, $2, $3, $4) ON CONFLICT (wamid) DO NOTHING`,
    [String(wamid), userId, String(kind), via || null]
  );
}

/* Who a tracked message was for, and what kind it was. Null for the ordinary
   chat replies we never track. signupfailed.js asks this when one fails. */
async function outboundOwner(wamid) {
  if (!enabled || !wamid) return null;
  const r = await pool.query('SELECT user_id, kind FROM outbound_messages WHERE wamid = $1', [String(wamid)]);
  return r.rows[0] || null;
}

/* Meta's callbacks do not arrive in order: "read" can beat "delivered", and a
   late "sent" must never drag a read message back to sent. Ranked so the row
   only ever moves forwards. "failed" outranks "sent" (a message that failed
   after being sent did fail) but a delivered or read one is never turned into a
   failure by a stray callback.

   Returns how many rows it touched. Zero is normal and not an error: most of
   what Meta reports on is an ordinary chat reply we never chose to track. */
const STATUS_RANK = (expr) =>
  `(CASE ${expr} WHEN 'read' THEN 4 WHEN 'delivered' THEN 3 WHEN 'failed' THEN 2 WHEN 'sent' THEN 1 ELSE 0 END)`;

async function applyMessageStatus({ wamid, status, timestamp, errorCode, errorTitle }) {
  if (!enabled || !wamid || !status) return 0;
  const r = await pool.query(
    `UPDATE outbound_messages SET
        status       = CASE WHEN ${STATUS_RANK('$2::text')} >= ${STATUS_RANK('status')} THEN $2::text ELSE status END,
        delivered_at = CASE WHEN $2::text = 'delivered' THEN COALESCE(delivered_at, to_timestamp($3::double precision), now()) ELSE delivered_at END,
        read_at      = CASE WHEN $2::text = 'read'      THEN COALESCE(read_at,      to_timestamp($3::double precision), now()) ELSE read_at END,
        failed_at    = CASE WHEN $2::text = 'failed'    THEN COALESCE(failed_at,    to_timestamp($3::double precision), now()) ELSE failed_at END,
        error_code   = CASE WHEN $2::text = 'failed' THEN $4::text ELSE error_code END,
        error_title  = CASE WHEN $2::text = 'failed' THEN $5::text ELSE error_title END
      WHERE wamid = $1`,
    [String(wamid), String(status), Number.isFinite(Number(timestamp)) ? Number(timestamp) : null,
      errorCode == null ? null : String(errorCode), errorTitle ? String(errorTitle).slice(0, 200) : null]
  );
  return r.rowCount || 0;
}

/* One row per visit, not per request: the settings page calls its API more than
   once while it loads and again on refresh, and counting each would make
   everybody look like they opened it five times. */
async function noteSettingsOpen(userId) {
  if (!enabled || !userId) return;
  await pool.query(
    `INSERT INTO settings_opens (user_id)
     SELECT $1::text WHERE NOT EXISTS (
       SELECT 1 FROM settings_opens WHERE user_id = $1::text AND opened_at > now() - interval '10 minutes'
     )`,
    [userId]
  );
}

// Append chat turns. msgs = [{ role, content }, …]
async function appendMessages(userId, msgs) {
  if (!enabled || !userId || !msgs || !msgs.length) return;
  const values = [];
  const params = [];
  msgs.forEach((m, i) => {
    // 'voice' or 'text'. Anything else, including undefined, is stored as NULL
    // so an unknown medium can never be mistaken for a known one.
    const medium = m.medium === 'voice' || m.medium === 'text' ? m.medium : null;
    params.push(userId, m.role, fc.encrypt(String(m.content || '')), medium);
    values.push(`($${i * 4 + 1}, $${i * 4 + 2}, $${i * 4 + 3}, $${i * 4 + 4})`);
  });
  await pool.query(
    `INSERT INTO messages (user_id, role, content, medium) VALUES ${values.join(',')}`,
    params
  );
}

/* Decrypt a batch of message rows on the way out. A row we can't read (wrong
   or rotated key) is DROPPED rather than passed on: sending ciphertext to
   Claude would produce a confused reply, and an empty string isn't a valid
   message. Losing history is bad; a broken conversation for someone who needed
   to talk is worse. fieldcrypto logs every failure. */
function decryptRows(rows) {
  const out = [];
  let unreadable = 0;
  for (const row of rows) {
    const content = fc.decrypt(row.content);
    if (content === null) { unreadable++; continue; }
    out.push({ ...row, content });
  }
  if (unreadable) {
    console.error(`[DB] ${unreadable} message(s) could not be decrypted and were skipped.`);
  }
  return out;
}

/* ─── Rolling long-term memory ──────────────────────────────────────────────── */

async function getMemory(userId) {
  if (!enabled || !userId) return null;
  /* upto_at: when the last message folded into the notes was written, so the
     sponsor is told how old the notes are (server.js buildMemoryBlock). */
  const r = await pool.query(
    `SELECT u.memory_digest, u.memory_digest_upto,
            (SELECT m.created_at FROM messages m WHERE m.id = u.memory_digest_upto) AS upto_at
       FROM users u WHERE u.user_id = $1`,
    [userId]
  );
  const row = r.rows[0];
  if (!row || !row.memory_digest) return null;
  // An unreadable digest is treated as "no digest yet" rather than an error —
  // the recent window still reaches Claude, so the conversation keeps working.
  const digest = fc.decrypt(row.memory_digest);
  if (digest === null) return null;
  return {
    digest,
    upto: Number(row.memory_digest_upto) || 0,
    uptoAt: row.upto_at ? new Date(row.upto_at).toISOString() : null,
  };
}

/* ─── A rename has to reach the notes too ────────────────────────────────────
   Bilal renamed his sponsor, and it kept answering with the old name some of
   the time. Adding a block that says "your name is X" was not enough on its
   own, because the stored digest still said the old one in its own words. Two
   confident statements in the same prompt, and which one wins comes out
   differently on different samples, which is exactly the "sometimes" he saw.

   So the contradiction is removed rather than argued with. Whole words only, so
   renaming a sponsor to "Al" cannot turn "always" into "Always" further down
   the note. Returns whether anything actually changed, for the log. */
async function renameInMemory(userId, from, to) {
  if (!enabled || !userId || !from || !to || from === to) return false;
  const m = await getMemory(userId);
  if (!m || !m.digest) return false;
  const escaped = String(from).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\b${escaped}\\b`, 'gi');
  if (!re.test(m.digest)) return false;
  await saveMemory(userId, m.digest.replace(re, to), m.upto);
  return true;
}

async function saveMemory(userId, digest, upto) {
  if (!enabled || !userId) return;
  await pool.query(
    'UPDATE users SET memory_digest = $2, memory_digest_upto = $3 WHERE user_id = $1',
    [userId, fc.encrypt(digest), upto]
  );
}

/* ─── Where they are in the steps (see steps.js) ─────────────────────────── */

async function getSteps(userId) {
  if (!enabled || !userId) return null;
  const r = await pool.query(
    `SELECT step_program, step_number, step_part, step_work, step_work_at, step_since, step_updated_at
       FROM users WHERE user_id = $1`,
    [userId]
  );
  const row = r.rows[0];
  if (!row || !row.step_number) return null;
  // Unreadable words are dropped rather than failing the whole record: the
  // step number alone is still worth knowing.
  const dec = (v) => (v ? fc.decrypt(v) : null);
  return {
    program: row.step_program || null,
    step: Number(row.step_number),
    part: dec(row.step_part),
    work: dec(row.step_work),
    workAt: row.step_work_at ? new Date(row.step_work_at).toISOString() : null,
    since: row.step_since ? new Date(row.step_since).toISOString() : null,
    updatedAt: row.step_updated_at ? new Date(row.step_updated_at).toISOString() : null,
  };
}

/* Writes what the sponsor just marked. Merges with what is saved rather than
   replacing it, because the marker carries only what changed in that reply:
   - a new step number starts that step: since moves, and the old piece of work
     goes unless this reply gave a new one
   - the same step keeps its since date, and keeps its piece of work unless a
     new one was given
   - one step up from the saved one also counts the saved one as finished
   Returns what happened, for the log. */
async function saveSteps(userId, next) {
  if (!enabled || !userId || !next || !next.step) return null;
  const cur = await getSteps(userId).catch(() => null);
  const changedStep = !cur || cur.step !== next.step;
  const now = new Date();
  const program = next.program || (cur && cur.program) || null;
  const part = next.part || (changedStep ? null : cur.part) || null;
  let work, workAt;
  if (next.work) {
    const same = cur && !changedStep && cur.work === next.work;
    work = next.work;
    workAt = same ? cur.workAt : now;
  } else if (changedStep) {
    work = null; workAt = null;
  } else {
    work = cur.work; workAt = cur.workAt;
  }
  const since = changedStep ? now : (cur.since || now);
  const r = await pool.query(
    `UPDATE users SET step_program = $2, step_number = $3, step_part = $4, step_work = $5,
            step_work_at = $6, step_since = $7, step_updated_at = now()
      WHERE user_id = $1`,
    [userId, program, next.step, part ? fc.encrypt(part) : null, work ? fc.encrypt(work) : null, workAt, since]
  );
  if (!r.rowCount) return { saved: false };
  const events = [];
  if (changedStep) {
    if (cur && next.step === cur.step + 1) events.push(['finished', cur.step]);
    events.push(['started', next.step]);
  }
  for (const [kind, step] of events) {
    await pool.query(
      'INSERT INTO step_events (user_id, program, step, kind) VALUES ($1, $2, $3, $4)',
      [userId, program, step, kind]
    );
  }
  return { saved: true, changedStep, from: cur ? cur.step : null, to: next.step, newWork: !!next.work && (!cur || cur.work !== next.work) };
}

/* For the North Star page: how many people have a saved step, which step, and
   how many started or finished one in the last 7 days. Counts only, no words,
   and the same exclusions as every other number there. */
async function stepMetrics() {
  if (!enabled) return null;
  const [byStep, recent, first] = await Promise.all([
    pool.query(`
      SELECT step_number::int AS step, COUNT(DISTINCT ${PERSON_KEY})::int AS people
        FROM users WHERE step_number IS NOT NULL${NOT_EXCLUDED}
       GROUP BY step_number ORDER BY step_number`),
    pool.query(`
      SELECT e.kind, COUNT(*)::int AS n
        FROM step_events e JOIN users u ON u.user_id = e.user_id
       WHERE e.at > now() - interval '7 days'${NOT_EXCLUDED_U}
       GROUP BY e.kind`),
    pool.query('SELECT MIN(at) AS first FROM step_events'),
  ]);
  const per = {};
  let people = 0;
  for (const row of byStep.rows) { per[row.step] = row.people; people += row.people; }
  const kinds = Object.fromEntries(recent.rows.map((x) => [x.kind, x.n]));
  return {
    peopleWithAStep: people,
    byStep: per,
    startedLast7d: kinds.started || 0,
    finishedLast7d: kinds.finished || 0,
    countingSince: first.rows[0] && first.rows[0].first ? new Date(first.rows[0].first).toISOString() : null,
  };
}

/* Turns that have aged out of the recent window and haven't been summarized yet.
   Keeps the most recent `recentKeep` verbatim (those still go to Claude in full),
   returns older ones with id > sinceId, oldest-first, ready to fold into the
   digest. Also reports the total so the caller can decide it's worth a summary. */
async function getAgedOutMessages(userId, recentKeep, sinceId) {
  if (!enabled || !userId) return { rows: [], total: 0 };
  const total = (await pool.query(
    'SELECT COUNT(*)::int n FROM messages WHERE user_id = $1', [userId]
  )).rows[0].n;
  const r = await pool.query(
    `SELECT id, role, content, created_at FROM (
       SELECT id, role, content, created_at, ROW_NUMBER() OVER (ORDER BY id DESC) AS rn
       FROM messages WHERE user_id = $1
     ) t WHERE rn > $2 AND id > $3 ORDER BY id ASC`,
    [userId, recentKeep, sinceId]
  );
  return { rows: decryptRows(r.rows), total };
}

// Last `limit` turns in chronological order (Claude context cap lives here).
/* When a message was written, carried on the message itself so the sponsor can
   be shown where time passed (server.js withTimeMarkers).

   NON-ENUMERABLE ON PURPOSE. History objects go to the Anthropic API exactly as
   they are, from more than one place, and the API refuses any field it does
   not know. JSON.stringify skips a non-enumerable property, so nothing that
   serialises a message can ever send it. A copy made with {...m} drops it too,
   which only means that one message gets no date, never a failed request.

   Why it was needed (13 Nov): the history arrived as 40 undated turns, so
   August, October and November read as one night. A long-standing member
   corrected the sponsor three times ("It's not the same night. It's weeks
   later") and then asked to have everything deleted. */
function stampTime(msg, at) {
  const t = at ? new Date(at) : null;
  if (msg && t && !Number.isNaN(t.getTime())) {
    Object.defineProperty(msg, 'at', { value: t.toISOString(), enumerable: false, writable: true, configurable: true });
  }
  return msg;
}

async function getHistory(userId, limit = 40) {
  if (!enabled || !userId) return null;
  const r = await pool.query(
    `SELECT role, content, created_at FROM (
       SELECT id, role, content, created_at FROM messages WHERE user_id = $1 ORDER BY id DESC LIMIT $2
     ) t ORDER BY id ASC`,
    [userId, limit]
  );
  // Same { role, content } shape as before; the time rides along unseen.
  return decryptRows(r.rows).map((row) => stampTime({ role: row.role, content: row.content }, row.created_at));
}

/* Every "this meeting did not work" report from the last `days`, across
   everybody, newest first. The meeting finder stops offering those links
   until their listing is updated (meetings.hiddenFrom). */
async function meetingReports(days = 60) {
  if (!enabled) return [];
  const r = await pool.query(
    `SELECT detail->>'link' AS link, detail->>'what' AS what, detail->>'fix' AS fix, created_at
       FROM account_events
      WHERE event = 'meeting_problem' AND created_at > now() - make_interval(days => $1::int)
      ORDER BY id DESC LIMIT 500`,
    [days]
  );
  return r.rows.map((x) => ({ link: x.link, what: x.what, fix: x.fix || null, at: new Date(x.created_at).toISOString() }));
}

/* Every check a person has made on a reported meeting, newest first. */
async function meetingChecks() {
  if (!enabled) return [];
  const r = await pool.query(
    'SELECT link, verdict, new_link, passcode, created_at FROM meeting_checks ORDER BY id DESC LIMIT 2000'
  );
  return r.rows.map((x) => ({ link: x.link, verdict: x.verdict, newLink: x.new_link, passcode: x.passcode, at: new Date(x.created_at).toISOString() }));
}

async function addMeetingCheck({ link, verdict, newLink = null, passcode = null }) {
  if (!enabled) return;
  await pool.query(
    'INSERT INTO meeting_checks (link, verdict, new_link, passcode) VALUES ($1, $2, $3, $4)',
    [link, verdict, newLink, passcode]
  );
}

/* The sponsor's own replies that went out as voice notes this past week,
   newest first. The history it is shown is words only, so on 26 Oct, asked
   for the text of a voice note it had sent nine minutes before, it said
   everything from it had been text. */
async function recentVoiceReplies(userId, limit = 5) {
  if (!enabled || !userId) return [];
  const r = await pool.query(
    `SELECT content, created_at FROM messages
     WHERE user_id = $1 AND role = 'assistant' AND medium = 'voice' AND created_at > now() - interval '7 days'
     ORDER BY id DESC LIMIT $2`,
    [userId, limit]
  );
  return decryptRows(r.rows);
}

/* When did this person last say anything, before the message being answered
   right now? getSponsorReply calls this BEFORE persistExchange writes the
   current turn, so it is genuinely the previous contact and not this one.

   The sponsor had no sense of time at all until this existed. Two weeks could
   pass and it would carry on as though the conversation had never paused,
   which on a recovery product is the difference between "good to hear from
   you" and "it's been a couple of weeks, how have you been". */
async function getLastMessageAt(userId) {
  if (!enabled || !userId) return null;
  /* role = 'user' ONLY. The messages table holds both sides, so without this
     filter the "last message" is usually the sponsor's own reply, and the
     answer to "when did this person last write to me" is wrong in both places
     that ask it: the gap shown to the model, and the burst detection that
     decides whether to quote. */
  const r = await pool.query(
    "SELECT created_at FROM messages WHERE user_id = $1 AND role = 'user' ORDER BY id DESC LIMIT 1",
    [userId]
  );
  return (r.rows[0] && r.rows[0].created_at) || null;
}

/* One person can hold several rows in `users`, for two separate reasons, and
   counting rows therefore overstates how many people exist.

   Registering twice makes a second row. The browser mints a fresh reg-<uuid>
   per visit and /register keys on it, so nothing recognises a returning person
   even when the email matches exactly. Matt alone is three rows.

   And every web registrant with a phone number is deliberately written twice:
   once as reg-<uuid> and once as wa-<E.164>, so their sponsor knows them when
   they message WhatsApp. That mirror is doing its job, but it is not a second
   person.

   PERSON_KEY collapses both: email first because it survives someone changing
   their number, then phone, and only then the row id for the WhatsApp walk-ups
   who have neither. Used for every count that answers "how many people". */
const PERSON_KEY = `LOWER(COALESCE(NULLIF(email, ''), NULLIF(phone, ''), user_id))`;

/* ─── People who are not customers ──────────────────────────────────────────
   Mariam and her husband use the product themselves. They are not users of a
   business, and their conversations are personal, so they should not sit in a
   metric Matt reads or on the page where he reads other people's threads. Same
   applies to any internal or test account: Bilal's QA runs put 138 messages
   into a product with 33 people in it, which moves every average he looks at.

   The identifiers live in the Render env and NEVER in this file. This repo is
   public, and putting somebody's personal email in it to exclude them from a
   report would be a worse privacy failure than the one being fixed.

   Set EXCLUDED_PEOPLE to a comma-separated list of emails or phone numbers,
   matched against the same PERSON_KEY everything else groups on, so a person
   with a website row and a WhatsApp row goes with both. */
const EXCLUDED = String(process.env.EXCLUDED_PEOPLE || '')
  .split(',')
  .map((x) => x.trim().toLowerCase())
  .filter(Boolean)
  /* Inlined into SQL below, so anything that is not plainly an email or a phone
     number is dropped rather than trusted. These come from our own env, but a
     value that reaches a query without being checked is a habit worth not
     having. */
  .filter((x) => {
    const safe = /^[a-z0-9@._+-]+$/.test(x);
    if (!safe) console.error(`[db] ignoring unsafe EXCLUDED_PEOPLE entry: ${JSON.stringify(x)}`);
    return safe;
  });

// Appended to any query that groups or counts by person. Empty when nobody is
// excluded, so the SQL is unchanged in that case.
/* Some people we need to exclude were here before we recorded an email, so
   there is nothing stable to match on but the name they gave. EXCLUDED_NAMES
   handles those, matched exactly and case-insensitively.

   A blunter instrument than an email, deliberately kept separate from it: a
   real person who happens to share the name would be hidden from every metric
   without anyone noticing. Use it for the handful of internal accounts that
   have no better identifier, prefer EXCLUDED_PEOPLE whenever an email exists,
   and the count is logged at boot so this cannot quietly grow. */
const EXCLUDED_NAMES = String(process.env.EXCLUDED_NAMES || '')
  .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)
  .filter((x) => {
    const safe = /^[a-z0-9 .'-]+$/.test(x);
    if (!safe) console.error(`[db] ignoring unsafe EXCLUDED_NAMES entry: ${JSON.stringify(x)}`);
    return safe;
  });

/* A person is excluded if ANY of their rows carries an excluded name, because
   the website row and the WhatsApp row are the same human. */
const nameClause = (col) => EXCLUDED_NAMES.length
  ? ` AND ${col} NOT IN (SELECT ${PERSON_KEY} FROM users
        WHERE LOWER(TRIM(COALESCE(name, ''))) IN (${EXCLUDED_NAMES.map((n) => `'${n}'`).join(', ')}))`
  : '';

/* The same condition for queries that join users as `u`, where a bare `email`
   would be ambiguous. */
const PERSON_KEY_U = `LOWER(COALESCE(NULLIF(u.email, ''), NULLIF(u.phone, ''), u.user_id))`;
/* The condition, for whichever column holds the person key in a given query.
   One helper so a new query cannot accidentally filter on emails but not names. */
function notExcluded(col) {
  let sql = '';
  if (EXCLUDED.length) sql += ` AND ${col} NOT IN (${EXCLUDED.map((e) => `'${e}'`).join(', ')})`;
  sql += nameClause(col);
  return sql;
}
const NOT_EXCLUDED = notExcluded(PERSON_KEY);
const NOT_EXCLUDED_U = notExcluded(PERSON_KEY_U);

if (EXCLUDED.length || EXCLUDED_NAMES.length) {
  console.log(`[db] excluding ${EXCLUDED.length} identifier(s) and ${EXCLUDED_NAMES.length} name(s) from metrics and the reader`);
}

/* ── What Claude costs, split by who it was for (spend.js) ─────────────────

   SPEND_SOURCES is the whole list. `testing` arrives only through the admin
   endpoint the test runner reports to; the live server only ever writes
   `members` or `team`. */
const SPEND_SOURCES = ['members', 'team', 'testing'];

async function recordSpend(source, row, day) {
  if (!enabled || !pool) return;
  if (!SPEND_SOURCES.includes(source)) throw new Error(`unknown spend source ${source}`);
  const n = (v) => Math.max(0, Math.round(Number(v) || 0));
  const cost = Math.max(0, Number(row.cost) || 0);
  await pool.query(
    `INSERT INTO ai_spend (day, source, kind, model, calls, input_tokens, cache_write_tokens,
                           cache_read_tokens, output_tokens, cost_usd)
     VALUES (COALESCE($1::date, (now() AT TIME ZONE 'UTC')::date), $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (day, source, kind, model) DO UPDATE SET
       calls              = ai_spend.calls + EXCLUDED.calls,
       input_tokens       = ai_spend.input_tokens + EXCLUDED.input_tokens,
       cache_write_tokens = ai_spend.cache_write_tokens + EXCLUDED.cache_write_tokens,
       cache_read_tokens  = ai_spend.cache_read_tokens + EXCLUDED.cache_read_tokens,
       output_tokens      = ai_spend.output_tokens + EXCLUDED.output_tokens,
       cost_usd           = ai_spend.cost_usd + EXCLUDED.cost_usd`,
    [day || null, source, String(row.kind || 'reply').slice(0, 40), String(row.model || 'unknown').slice(0, 80),
      Math.max(1, n(row.calls)), n(row.input), n(row.cacheWrite), n(row.cacheRead), n(row.output), cost],
  );
}

/* Is this user id one of the team's own accounts? The same EXCLUDED_PEOPLE /
   EXCLUDED_NAMES rule every metric uses, so "team" here is exactly the people
   the rest of the dashboard already leaves out. Remembered for an hour so a
   busy conversation is one lookup, not one per reply. An id with no users row
   yet counts as a member. */
const teamCache = new Map();
async function isTeamUser(userId) {
  if (!enabled || !pool || !userId) return false;
  const hit = teamCache.get(userId);
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.team;
  const { rows } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM users WHERE user_id = $1)                  AS known,
            EXISTS (SELECT 1 FROM users WHERE user_id = $1${NOT_EXCLUDED})  AS counted`,
    [userId],
  );
  const team = !!(rows[0] && rows[0].known && !rows[0].counted);
  teamCache.set(userId, { at: Date.now(), team });
  return team;
}

/* The last 14 days, for the dashboard. Members' replies and people come from
   the same tables and the same exclusions as the rest of the page, so a cost
   per reply here divides like for like. */
async function getSpend() {
  if (!enabled || !pool) return null;
  const [byDay, since, kinds, members] = await Promise.all([
    pool.query(`
      SELECT day::text AS day, source, SUM(cost_usd)::float AS cost, SUM(calls)::int AS calls
      FROM ai_spend WHERE day > (now() AT TIME ZONE 'UTC')::date - 14
      GROUP BY 1, 2 ORDER BY 1, 2`),
    pool.query(`SELECT MIN(day)::text AS since FROM ai_spend`),
    pool.query(`
      SELECT source, kind, SUM(cost_usd)::float AS cost, SUM(calls)::int AS calls
      FROM ai_spend WHERE day > (now() AT TIME ZONE 'UTC')::date - 7
      GROUP BY 1, 2 ORDER BY 3 DESC`),
    pool.query(`
      SELECT COUNT(*) FILTER (WHERE m.role = 'assistant')::int AS replies,
             COUNT(DISTINCT LOWER(COALESCE(NULLIF(u.email, ''), NULLIF(u.phone, ''), u.user_id)))
               FILTER (WHERE m.role = 'user')::int AS people
      FROM messages m JOIN users u ON u.user_id = m.user_id
      WHERE m.created_at >= ((now() AT TIME ZONE 'UTC')::date - 6)::timestamp AT TIME ZONE 'UTC'
        AND m.created_at >= COALESCE((SELECT MIN(day) FROM ai_spend), now()::date)::timestamp AT TIME ZONE 'UTC'
        ${NOT_EXCLUDED_U}`),
  ]);
  const last7 = { members: 0, team: 0, testing: 0 };
  kinds.rows.forEach((r) => { if (r.source in last7) last7[r.source] += r.cost; });
  return {
    since: since.rows[0] && since.rows[0].since,
    byDay: byDay.rows,
    last7,
    kinds: kinds.rows,
    memberReplies7d: members.rows[0] ? members.rows[0].replies : 0,
    memberPeople7d: members.rows[0] ? members.rows[0].people : 0,
  };
}

// North-star + usage aggregates for /api/metrics/northstar.
async function getMetrics() {
  if (!enabled) return null;
  const [users, activity, byDay] = await Promise.all([
    pool.query(`
      SELECT COUNT(DISTINCT ${PERSON_KEY})::int AS registered,
             COUNT(DISTINCT ${PERSON_KEY}) FILTER (WHERE access = 'Paid')::int AS paid,
             COALESCE((
               /* One row per PERSON, not per row in users. Registration mirrors
                  people onto reg- and wa- ids, so somebody with three rows was
                  contributing three lifetimes to this total every single day.
                  Measured Aug 19: 192 the old way against 119 the honest way,
                  a 38% overstatement, on the number printed on the front of
                  getaisponsor.com. MIN(signup_date) because the honest answer
                  to "how long have they been here" is the first time they
                  arrived, not the last time a duplicate row was written. */
               SELECT SUM(GREATEST(0, (now()::date - first_signup::date)))
               FROM (SELECT ${PERSON_KEY} AS person, MIN(signup_date) AS first_signup
                     FROM users WHERE true${NOT_EXCLUDED} GROUP BY 1) people
             ), 0)::int AS cumulative_days,
             COUNT(DISTINCT ${PERSON_KEY}) FILTER (WHERE last_active > now() - interval '7 days')::int AS active_last_7d
      FROM users WHERE true${NOT_EXCLUDED}`),
    pool.query(`
      /* Same double count, quieter: activity_days is keyed by user_id, so one
         person turning up on one day under two mirrored ids counted twice. A
         day somebody showed up is one day, however many rows they own. */
      SELECT COUNT(DISTINCT (LOWER(COALESCE(NULLIF(u.email, ''), NULLIF(u.phone, ''), u.user_id)), a.day))::int AS total_active_days,
             COUNT(DISTINCT LOWER(COALESCE(NULLIF(u.email, ''), NULLIF(u.phone, ''), u.user_id)))::int AS users_who_chatted,
             COALESCE(SUM(a.messages), 0)::int AS total_messages
      FROM activity_days a
      JOIN users u ON u.user_id = a.user_id
      WHERE true${NOT_EXCLUDED_U}`),
    /* One person, one day: the day they first arrived. Grouping rows by their
       own date counted somebody whose website and WhatsApp rows were written
       on different days on both days, so the North Star's "here over a day"
       said 84 next to 83 people (Mariam, 23 Dec 2026). Same MIN(signup_date)
       as cumulative_days above. */
    pool.query(`
      SELECT first_signup::date AS day, COUNT(*)::int AS n
      FROM (SELECT ${PERSON_KEY} AS person, MIN(signup_date) AS first_signup
            FROM users WHERE true${NOT_EXCLUDED} GROUP BY 1) people
      GROUP BY 1 ORDER BY 1`),
  ]);
  /* ── What actually happened in the last 7 days ──────────────────────────
     Everything above is cumulative, which is exactly the complaint: a total
     that only ever rises cannot tell you whether this week was good. Matt's
     ask was week on week movement, so the window is computed here rather than
     inferred by whoever is rendering it. Same de-duplication as the totals:
     one person turning up under two mirrored ids is one person, one day. */
  const week = await pool.query(`
    SELECT
      (SELECT COUNT(*)::int FROM (
         SELECT DISTINCT LOWER(COALESCE(NULLIF(u.email, ''), NULLIF(u.phone, ''), u.user_id)) AS person, a.day
         FROM activity_days a JOIN users u ON u.user_id = a.user_id
         WHERE true${NOT_EXCLUDED_U} AND a.day > now()::date - 7) d)                              AS active_days_7d,
      (SELECT COUNT(DISTINCT LOWER(COALESCE(NULLIF(u.email, ''), NULLIF(u.phone, ''), u.user_id)))::int
         FROM activity_days a JOIN users u ON u.user_id = a.user_id
         WHERE true${NOT_EXCLUDED_U} AND a.day > now()::date - 7)                                 AS people_who_showed_7d,
      (SELECT COALESCE(SUM(a.messages), 0)::int
         FROM activity_days a JOIN users u ON u.user_id = a.user_id
         WHERE true${NOT_EXCLUDED_U} AND a.day > now()::date - 7)                                 AS messages_7d,
      (SELECT COUNT(*)::int FROM (
         SELECT ${PERSON_KEY} AS person, MIN(signup_date) AS first_signup
         FROM users WHERE true${NOT_EXCLUDED} GROUP BY 1) p
       WHERE p.first_signup > now() - interval '7 days')                AS signups_7d`);

  const signupsByDay = {};
  byDay.rows.forEach((r) => {
    signupsByDay[new Date(r.day).toISOString().slice(0, 10)] = r.n;
  });
  return { ...users.rows[0], ...activity.rows[0], ...week.rows[0], signupsByDay };
}

/* ─── The Sunday weekly review, week by week ────────────────────────────────
   Matt, 18 Oct: "are we able to measure/track the weekly click through rate
   on this? ... like 1 in 3 people go to it ... it's kinda a reactivation and
   reuptake metric". Per person, team and tests left out, for each review
   Sunday: how many it went to, were delivered it, read it (WhatsApp read
   receipts, which people can switch off, so a floor), and opened their page in
   the seven days after. `everyone` is every registered person by that Sunday,
   active or not, the share Matt asked for. Aggregates only. A review sent late
   on Saturday in UTC is already Sunday for most people, so it counts there. */
async function getWeeklyReviewStats(weeks = 6) {
  if (!enabled) return [];
  const sundayOf = (col) => `((${col} AT TIME ZONE 'UTC')::date + ((7 - EXTRACT(DOW FROM ${col} AT TIME ZONE 'UTC')::int) % 7))`;
  const [rows, people] = await Promise.all([
    pool.query(`
      WITH per AS (
        SELECT ${sundayOf('o.sent_at')} AS sunday, ${PERSON_KEY_U} AS person, MIN(o.sent_at) AS first_sent,
               BOOL_OR(o.delivered_at IS NOT NULL OR o.status IN ('delivered', 'read')) AS delivered,
               BOOL_OR(o.read_at IS NOT NULL OR o.status = 'read') AS was_read
          FROM outbound_messages o JOIN users u ON u.user_id = o.user_id
         WHERE o.kind = 'weekly' AND o.sent_at > now() - make_interval(weeks => $1::int)${NOT_EXCLUDED_U}
         GROUP BY 1, 2
      ),
      opens AS (
        SELECT ${PERSON_KEY_U} AS person, s.opened_at
          FROM settings_opens s JOIN users u ON u.user_id = s.user_id
      )
      SELECT p.sunday,
             COUNT(*)::int                                AS sent,
             COUNT(*) FILTER (WHERE p.delivered)::int     AS delivered,
             COUNT(*) FILTER (WHERE p.was_read)::int      AS read,
             COUNT(*) FILTER (WHERE EXISTS (
               SELECT 1 FROM opens x WHERE x.person = p.person
                 AND x.opened_at >= p.first_sent AND x.opened_at < p.first_sent + interval '7 days'))::int AS opened
        FROM per p GROUP BY p.sunday ORDER BY p.sunday DESC`, [weeks]),
    pool.query(`SELECT MIN(signup_date) AS first_signup FROM users WHERE true${NOT_EXCLUDED} GROUP BY ${PERSON_KEY}`),
  ]);
  const firsts = people.rows.map((r) => (r.first_signup ? new Date(r.first_signup).getTime() : 0));
  return rows.rows.map((r) => {
    const sunday = new Date(r.sunday);
    const endOfSunday = Date.UTC(sunday.getUTCFullYear(), sunday.getUTCMonth(), sunday.getUTCDate() + 1);
    return {
      sunday: sunday.toISOString().slice(0, 10),
      everyone: firsts.filter((t) => t < endOfSunday).length,
      sent: r.sent, delivered: r.delivered, read: r.read, opened: r.opened,
    };
  });
}

/* ─── Who they are / what they're doing ─────────────────────────────────────
   Replaces the June-22 "GHL reporting dashboard" spec (86aj5mrtp), which asked
   for qualified leads / meetings booked / pipeline value — a lead-gen funnel
   that doesn't exist in this product. Nobody books a meeting to get a $5 AI
   sponsor. These are the questions the product can actually answer, and Matt
   asked for exactly them on the Jul 14 call: what program they're in, where
   they came from, how many messages people are doing per day.

   Aggregates only — never names, emails or message content. Recovery
   conversations do not leave the database.                                   */
async function getBreakdowns() {
  if (!enabled) return null;

  /* ⚠️ Every count here is per PERSON, not per row in users.
     These used to be COUNT(*) FROM users, which counted rows. One human holds
     two rows (reg- from the website, wa- from WhatsApp), so on 2 Sep 2026 the
     access split read Beta 44 / Paid 4 / Unpaid 3, totalling 51 against 27 real
     people, and the paid figure was exactly double the truth. Matt asked for
     paid vs unpaid in the weekly post, so this had to be right before it could
     be published rather than after somebody acted on it. */
  const [program, stage, access, channel, msgsByDay, source, firstPage] = await Promise.all([
    // program is stored comma-joined ("AA, NA") — one person can be in several,
    // so this legitimately sums to more than the number of people.
    pool.query(`
      SELECT trim(p) AS k, COUNT(DISTINCT ${PERSON_KEY})::int AS n
      FROM users, unnest(string_to_array(NULLIF(program, ''), ',')) AS p
      WHERE true${NOT_EXCLUDED}
      GROUP BY 1 ORDER BY n DESC, 1`),
    /* One value per person. Their rows can disagree, because the website row is
       written at signup and the WhatsApp one later, so the most complete answer
       wins over a blank rather than being averaged into 'unknown'. */
    pool.query(`
      SELECT COALESCE(NULLIF(stage, ''), 'unknown') AS k, COUNT(*)::int AS n
      FROM (SELECT ${PERSON_KEY} AS person, MAX(NULLIF(stage, '')) AS stage
            FROM users WHERE true${NOT_EXCLUDED} GROUP BY 1) p
      GROUP BY 1 ORDER BY n DESC`),
    /* Access is ranked, not picked at random: somebody holding a Beta row and a
       Paid row is a paying customer. Reading it any other way would undercount
       revenue, which is the one direction that must never happen quietly. */
    pool.query(`
      SELECT access AS k, COUNT(*)::int AS n
      FROM (
        SELECT ${PERSON_KEY} AS person,
               CASE MAX(CASE access WHEN 'Paid'   THEN 3
                                    WHEN 'Unpaid' THEN 2
                                    WHEN 'Beta'   THEN 1 ELSE 0 END)
                 WHEN 3 THEN 'Paid' WHEN 2 THEN 'Unpaid'
                 WHEN 1 THEN 'Beta' ELSE 'unknown' END AS access
        FROM users WHERE true${NOT_EXCLUDED} GROUP BY 1
      ) p
      GROUP BY 1 ORDER BY n DESC`),
    /* Channel is the one breakdown that SHOULD sum to more than the headcount:
       the same person really does use both the website and WhatsApp, and that
       is worth seeing. Distinct people per channel, not rows. */
    pool.query(`
      SELECT k, COUNT(DISTINCT person)::int AS n FROM (
        SELECT ${PERSON_KEY} AS person,
               CASE
                 WHEN user_id LIKE 'reg-%'  THEN 'Website'
                 WHEN user_id LIKE 'wa-%'   THEN 'WhatsApp'
                 WHEN user_id LIKE 'web-%'  THEN 'Web chat only'
                 ELSE 'Other'
               END AS k
        FROM users WHERE true${NOT_EXCLUDED}
      ) c GROUP BY 1 ORDER BY n DESC`),
    pool.query(`
      SELECT day::text AS k, SUM(messages)::int AS n
      FROM activity_days
      WHERE day >= CURRENT_DATE - INTERVAL '29 days'
      GROUP BY 1 ORDER BY 1`),
    // How they found us. Pre-attribution rows are genuinely Unknown — never
    // fold them into Direct, which would credit a channel we can't evidence.
    pool.query(`
      SELECT COALESCE(source, 'Unknown') AS k, COUNT(*)::int AS n
      FROM (SELECT ${PERSON_KEY} AS person, MAX(NULLIF(acquired_from, '')) AS source
            FROM users WHERE true${NOT_EXCLUDED} GROUP BY 1) p
      GROUP BY 1 ORDER BY n DESC, 1`),
    /* The first page each person saw. Nobody before 12 Nov 2026 has one, and
       they are left out rather than lumped into an "Unknown" bar that would
       dwarf the real answer for months. The page says so. */
    pool.query(`
      SELECT page AS k, COUNT(*)::int AS n
      FROM (SELECT ${PERSON_KEY} AS person, MAX(NULLIF(first_page, '')) AS page
            FROM users WHERE true${NOT_EXCLUDED} GROUP BY 1) p
      WHERE page IS NOT NULL
      GROUP BY 1 ORDER BY n DESC, 1`),
  ]);
  const toObj = (rows) => Object.fromEntries(rows.map((r) => [r.k, r.n]));
  return {
    byProgram: toObj(program.rows),
    byStage: toObj(stage.rows),
    byAccess: toObj(access.rows),
    byChannel: toObj(channel.rows),
    bySource: toObj(source.rows),
    byFirstPage: toObj(firstPage.rows),
    messagesByDay: toObj(msgsByDay.rows),
  };
}

/* ─── Sign-ups by where they came from, week by week ─────────────────────────
   Matt, 28 Nov 2026: traffic data on the North Star, checked weekly, "to start
   looking more closely at early signals". GA4 counts visits; this counts the
   people who actually signed up, from our own records, using the same
   acquired_from label and first page the rest of the page uses. One row per
   person (PERSON_KEY), team and test accounts left out (NOT_EXCLUDED), dated
   by their earliest signup_date. Only counts leave this function, never who.
   Weeks are rolling 7-day blocks ending yesterday (UTC), the same blocks the
   GA4 numbers use, so a week's visits and sign-ups sit side by side. */
async function getSignupSources({ now = new Date(), weeks = 8 } = {}) {
  if (!pool) return null;
  const { rows } = await pool.query(`
    SELECT signed_up, source, page FROM (
      SELECT ${PERSON_KEY} AS person, MIN(signup_date) AS signed_up,
             MAX(NULLIF(acquired_from, '')) AS source, MAX(NULLIF(first_page, '')) AS page
      FROM users WHERE true${NOT_EXCLUDED} GROUP BY 1
    ) p
    WHERE signed_up >= now() - make_interval(days => $1)`, [7 * weeks + 2]);
  const end = new Date(now);
  end.setUTCHours(0, 0, 0, 0); // midnight today = the end of yesterday
  const day = 24 * 60 * 60 * 1000;
  const blocks = [];
  for (let w = weeks - 1; w >= 0; w--) {
    const to = new Date(end.getTime() - 7 * w * day);
    const from = new Date(to.getTime() - 7 * day);
    blocks.push({ from: from.toISOString().slice(0, 10), to: new Date(to.getTime() - day).toISOString().slice(0, 10),
                  start: from.getTime(), stop: to.getTime(), n: 0, bySource: {}, byPage: {} });
  }
  for (const r of rows) {
    const t = new Date(r.signed_up).getTime();
    const b = blocks.find((x) => t >= x.start && t < x.stop);
    if (!b) continue;
    b.n += 1;
    const src = r.source || 'Unknown';
    b.bySource[src] = (b.bySource[src] || 0) + 1;
    if (r.page) b.byPage[r.page] = (b.byPage[r.page] || 0) + 1;
  }
  const clean = blocks.map(({ start, stop, ...rest }) => rest);
  const latest = clean[clean.length - 1];
  return {
    from: latest.from,
    to: latest.to,
    signups: latest.n,
    previous: clean.length > 1 ? clean[clean.length - 2].n : null,
    bySource: latest.bySource,
    byFirstPage: latest.byPage,
    history: clean.map((b) => ({ from: b.from, to: b.to, signups: b.n })),
  };
}

/* ─── Cookie-free visit counter (visits.js, Mariam 1 Dec 2026) ───────────────
   One ping = one page view added to this hour's row for that page, source,
   tag and device; entries counts the ones that arrived from outside the site.
   The hour is cut in UTC so every row means the same hour whoever reads it. */
async function recordVisit({ path, source, campaign, device, entry }) {
  if (!pool) return;
  await pool.query(`
    INSERT INTO site_visits (hour, path, source, campaign, device, entries, views)
    VALUES (date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', $1, $2, $3, $4, $5, 1)
    ON CONFLICT (hour, path, source, campaign, device)
    DO UPDATE SET entries = site_visits.entries + EXCLUDED.entries, views = site_visits.views + 1`,
    [path, source || '', campaign || '', device || '', entry ? 1 : 0]);
}

/* The rows the traffic page needs (8 weeks and a bit), plus the first hour
   ever counted, so the page can say when counting started instead of showing
   the weeks before it as zero visits. */
async function getSiteVisitRows({ weeks = 8 } = {}) {
  if (!pool) return null;
  const [rows, first] = await Promise.all([
    pool.query(`SELECT hour, path, source, campaign, device, entries, views
                  FROM site_visits WHERE hour >= now() - make_interval(days => $1)`, [7 * weeks + 2]),
    pool.query('SELECT MIN(hour) AS since FROM site_visits'),
  ]);
  return { rows: rows.rows, since: first.rows[0] ? first.rows[0].since : null };
}

/* ─── How much each group uses the sponsor ─────────────────────────────────
   Matt, 21 Nov: how are the people from the AA WhatsApp group using it? And
   Mariam: the same for the beta testers and for anyone who pays. The page had
   who came from where, and how much everybody used it, but never the two
   together.

   One group per PERSON, decided in this order:
     1. joined with a group code (AAFOUNDER, NAFOUNDER...): that group, even if
        they pay later, so each group is followed from the day it arrived. How
        many of them pay comes back as `paying`.
     2. otherwise a Paid row anywhere: paying
     3. otherwise a Beta row: beta
     4. anything else (Unpaid, or no access saved): other
   Groups never overlap, so adding them up gives everyone.

   Messages and days come from activity_days, the same record as "this week"
   on the page, one message per thing they sent. Counts only, never words. */
async function getUsageByGroup() {
  if (!enabled) return null;
  const r = await pool.query(`
    WITH people AS (
      SELECT ${PERSON_KEY} AS person,
             MAX(CASE access WHEN 'Paid' THEN 3 WHEN 'Unpaid' THEN 2 WHEN 'Beta' THEN 1 ELSE 0 END) AS rank,
             MIN(UPPER(beta_code)) FILTER (WHERE UPPER(beta_code) LIKE '%FOUNDER') AS code,
             MIN(signup_date) AS first_signup
        FROM users WHERE true${NOT_EXCLUDED}
       GROUP BY 1
    ),
    grouped AS (
      SELECT person, first_signup, rank, code,
             CASE WHEN code IS NOT NULL THEN 'code'
                  WHEN rank = 3 THEN 'paid'
                  WHEN rank = 1 THEN 'beta'
                  ELSE 'other' END AS grp
        FROM people
    ),
    days AS (
      SELECT ${PERSON_KEY_U} AS person, a.day, SUM(a.messages)::int AS messages
        FROM activity_days a JOIN users u ON u.user_id = a.user_id
       WHERE true${NOT_EXCLUDED_U}
       GROUP BY 1, 2
    ),
    per AS (
      SELECT g.grp, g.code, g.rank, g.first_signup,
             COUNT(d.day) AS days_used,
             COUNT(d.day) FILTER (WHERE d.day > now()::date - 7) AS days_7d,
             COALESCE(SUM(d.messages), 0) AS messages,
             COALESCE(SUM(d.messages) FILTER (WHERE d.day > now()::date - 7), 0) AS messages_7d
        FROM grouped g LEFT JOIN days d ON d.person = g.person
       GROUP BY g.person, g.grp, g.code, g.rank, g.first_signup
    )
    SELECT grp, code,
           COUNT(*)::int                                                         AS people,
           COUNT(*) FILTER (WHERE first_signup > now() - interval '7 days')::int AS joined_7d,
           COUNT(*) FILTER (WHERE days_used > 0)::int                            AS wrote,
           COUNT(*) FILTER (WHERE days_used > 1)::int                            AS came_back,
           COUNT(*) FILTER (WHERE days_7d > 0)::int                              AS active_7d,
           COALESCE(SUM(messages_7d), 0)::int                                    AS messages_7d,
           COALESCE(SUM(messages), 0)::int                                       AS messages,
           COUNT(*) FILTER (WHERE rank = 3)::int                                 AS paying
      FROM per
     GROUP BY grp, code
     ORDER BY grp, code`);
  return r.rows.map((x) => ({
    group: x.grp,
    code: x.code || null,
    people: x.people,
    joined7d: x.joined_7d,
    wrote: x.wrote,
    cameBack: x.came_back,
    active7d: x.active_7d,
    messages7d: x.messages_7d,
    messages: x.messages,
    paying: x.paying,
  }));
}

// Look a code up without counting a redemption: what /register uses to record
// which code somebody joined with and how long it gives. null if unknown.
async function getBetaCode(code) {
  if (!enabled || !code) return null;
  const r = await pool.query(
    'SELECT code, active, days FROM beta_codes WHERE code = $1',
    [String(code).trim().toUpperCase()]
  );
  return r.rows[0] || null;
}

/* What somebody is on, for the sponsor to answer "is this free?" (see plan.js).
   Every identity of the same person (a website reg- row and a WhatsApp wa- row
   are one person), matched the way findAllIdentities matches, in ONE round
   trip: this runs on every reply, next to the settings link. Raw rows only;
   plan.js decides what they mean. */
async function getPlanFacts(userId) {
  if (!enabled || !userId) return null;
  const r = await pool.query(
    `WITH me AS (SELECT COALESCE(TRIM(email), '') AS email, COALESCE(TRIM(phone), '') AS phone FROM users WHERE user_id = $1)
     SELECT u.access, u.beta_code, u.beta_expires_at, u.stripe_subscription_id, b.days AS code_days
       FROM users u LEFT JOIN beta_codes b ON b.code = u.beta_code
      WHERE u.user_id = $1
         OR EXISTS (SELECT 1 FROM me WHERE (me.email <> '' AND LOWER(u.email) = LOWER(me.email))
                                        OR (me.phone <> '' AND u.phone = me.phone))`,
    [userId]
  );
  return r.rows;
}

// Validate a beta code and count the redemption. Returns true only if the code
// exists and is active. Unknown/killed codes return false.
async function redeemBetaCode(code) {
  if (!enabled || !code) return false;
  const r = await pool.query(
    `UPDATE beta_codes SET redeemed = redeemed + 1
       WHERE code = $1 AND active = true RETURNING code`,
    [code]
  );
  return r.rowCount > 0;
}

// Fire-and-forget: a failure to write the audit row must never block or fail
// the admin request itself, so errors are swallowed here (and logged) rather
// than thrown.
async function logAdminAccess(route, targetId, success, ip) {
  if (!enabled) return;
  try {
    await pool.query(
      `INSERT INTO admin_access_log (route, target_id, success, ip) VALUES ($1, $2, $3, $4)`,
      [route, targetId || null, success, ip || null]
    );
  } catch (err) {
    console.error('[DB] failed to write admin_access_log:', err.message);
  }
}

/* ─── Weekly review ─────────────────────────────────────────────────────────
   Storage for the end-of-week note. The logic lives in weekly.js; this is only
   the reading and writing.

   Every window here is [start, end] INCLUSIVE of both days, expressed as
   `< end + 1 day` so a message sent at 23:50 on the Sunday belongs to the week
   it was actually sent in. An exclusive end date would silently drop the last
   day of every week, which is the day most worth having. */

// The week's turns, oldest first, for the model to read.
async function getWeekMessages(userId, startDay, endDay, limit = 500) {
  if (!enabled || !userId) return [];
  const r = await pool.query(
    `SELECT id, role, content, created_at FROM messages
      WHERE user_id = $1
        AND created_at >= $2::date
        AND created_at <  ($3::date + INTERVAL '1 day')
      ORDER BY id ASC LIMIT $4`,
    [userId, startDay, endDay, limit]
  );
  return decryptRows(r.rows);
}

/* Counts for the week, plus the per-day shape the page draws as seven dots.
   Every day in the window is returned, including the zeros: the gaps are the
   informative part, and letting the front end infer them from missing keys is
   how a week with no Wednesday quietly becomes a six-day week.

   TWO DIFFERENT COUNTS, and conflating them is a real bug that shipped once.

   activity_days is the record of turning up, and clearConversation deliberately
   leaves it alone: somebody wiping the conversation should not also erase the
   fact that they showed up, which the north-star numbers are built on. So after
   a "start over" activity_days still says 15 messages while the messages table
   holds none of them.

   `readable` is the only honest answer to "how much can actually be summarised",
   because it counts the rows a summariser can still open. Gate on `readable`;
   the first version gated on the activity count and therefore sent a model off
   to find themes in a week it could only read two messages of, which is the
   exact fabrication the threshold exists to stop. `activeDays` stays from
   activity_days, because they really were there. */
async function getWeekActivity(userId, startDay, endDay) {
  if (!enabled || !userId) return { messages: 0, readable: 0, activeDays: 0, days: [] };
  const [act, msg] = await Promise.all([
    pool.query(
      `SELECT day::text AS day, messages FROM activity_days
        WHERE user_id = $1 AND day >= $2::date AND day <= $3::date
        ORDER BY day ASC`,
      [userId, startDay, endDay]),
    pool.query(
      `SELECT COUNT(*)::int AS n FROM messages
        WHERE user_id = $1
          AND created_at >= $2::date
          AND created_at <  ($3::date + INTERVAL '1 day')`,
      [userId, startDay, endDay]),
  ]);
  const got = Object.fromEntries(act.rows.map((x) => [x.day, x.messages]));
  const days = [];
  const start = new Date(startDay + 'T00:00:00Z');
  for (let i = 0; i < 7; i++) {
    const d = new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10);
    days.push({ day: d, messages: got[d] || 0 });
  }
  return {
    messages: days.reduce((a, b) => a + b.messages, 0), // turned up, historical
    readable: msg.rows[0].n,                            // still summarisable
    activeDays: days.filter((d) => d.messages > 0).length,
    days,
  };
}

/* Returns true if THIS call created the row, false if somebody else already
   had, null on a real error. The caller uses that three-way answer to decide
   whether it owns delivery — see the UNIQUE note on the table. */
async function saveWeeklySummary(userId, weekStart, weekEnd, payload, stats) {
  if (!enabled || !userId) return null;
  const r = await pool.query(
    `INSERT INTO weekly_summaries (user_id, week_start, week_end, summary, stats, tone)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)
     ON CONFLICT (user_id, week_start) DO NOTHING
     RETURNING id`,
    [userId, weekStart, weekEnd, fc.encrypt(JSON.stringify(payload)),
     JSON.stringify(stats || {}), payload.tone || null]
  );
  return r.rowCount > 0;
}

function hydrateWeekly(row) {
  if (!row) return null;
  const plain = fc.decrypt(row.summary);
  // An unreadable summary is treated as absent, exactly as getMemory does: the
  // pane shows "not yet", which is survivable. Handing the page ciphertext is not.
  if (plain === null) return null;
  let payload;
  try { payload = JSON.parse(plain); } catch (e) { return null; }
  return {
    ...payload,
    weekStart: row.week_start instanceof Date ? row.week_start.toISOString().slice(0, 10) : String(row.week_start),
    weekEnd: row.week_end instanceof Date ? row.week_end.toISOString().slice(0, 10) : String(row.week_end),
    stats: row.stats || {},
    createdAt: row.created_at,
    delivered: !!row.delivered_at,
  };
}

// weekStart omitted = their most recent one, which is what the page opens on.
async function getWeeklySummary(userId, weekStart) {
  if (!enabled || !userId) return null;
  const r = weekStart
    ? await pool.query(
        `SELECT * FROM weekly_summaries WHERE user_id = $1 AND week_start = $2::date`,
        [userId, weekStart])
    : await pool.query(
        `SELECT * FROM weekly_summaries WHERE user_id = $1 ORDER BY week_start DESC LIMIT 1`,
        [userId]);
  return hydrateWeekly(r.rows[0]);
}

// Just the dates, for the "earlier weeks" picker. Never decrypts anything.
async function listWeeklySummaries(userId, limit = 12) {
  if (!enabled || !userId) return [];
  const r = await pool.query(
    `SELECT week_start::text AS start, week_end::text AS "end", tone
       FROM weekly_summaries WHERE user_id = $1
      ORDER BY week_start DESC LIMIT $2`,
    [userId, limit]
  );
  return r.rows;
}

async function markWeeklyDelivered(userId, weekStart, ok, note) {
  if (!enabled || !userId) return;
  await pool.query(
    `UPDATE weekly_summaries
        SET delivered_at = CASE WHEN $3 THEN now() ELSE delivered_at END,
            delivery_note = $4
      WHERE user_id = $1 AND week_start = $2::date`,
    [userId, weekStart, !!ok, note || null]
  );
}

/* Everyone who spoke during the closed week and has no row for it yet.

   Driven off `messages` rather than `users` on purpose: the question is who had
   a week worth reviewing, not who exists. Somebody who registered and never
   said anything is correctly absent from this, and so costs nothing. */
async function usersDueForWeekly(weekStart, weekEnd, limit = 25) {
  if (!enabled) return [];
  /* The phone comes back with the id now. Matt asked for these to land between
     9am and noon in each person's own morning, and their number is the only
     thing we hold that says where they are. See timezones.js. */
  const r = await pool.query(
    `SELECT m.user_id, MAX(u.phone) AS phone
       FROM messages m
       LEFT JOIN users u ON u.user_id = m.user_id
       LEFT JOIN weekly_summaries w
         ON w.user_id = m.user_id AND w.week_start = $1::date
      WHERE m.created_at >= $1::date
        AND m.created_at <  ($2::date + INTERVAL '1 day')
        AND w.id IS NULL
      GROUP BY m.user_id
      ORDER BY COUNT(*) DESC
      LIMIT $3`,
    [weekStart, weekEnd, limit]
  );
  return r.rows.map((x) => ({ userId: x.user_id, phone: x.phone || '' }));
}

/* Everyone who has talked to their sponsor before but wrote NOTHING since the
   closed week began, and so was never in usersDueForWeekly. Mariam, 26 Sep
   2026: they get a reminder too, "hey, I haven't heard from you for a while".

   Every clause is here to stop this becoming the thing people mute:

   - Nothing written since the week began. Somebody who wrote on the Sunday the
     week closed is not quiet, they are back, and they are left alone.
   - No row for this week yet, so a second run never sends a second message.
   - No weekly row of any kind in the last five days. The Saturday evening runs
     still look at the PREVIOUS week (that is the Sydney cover), so without this
     somebody in Sydney could be written to at 23:00 UTC for last week and again
     an hour later for this one. At most one weekly message per person per five
     days, whatever the week labels say.
   - Not mid-deletion, and not anybody who told their sponsor to stop checking
     in on them (checkinOptIn === false). Asking us to stop means stop.
   - A phone to reach them on. A web-chat-only row has nowhere to send this.
   - Two in a row and then silence. If their last `stopAfter` weekly rows were
     both silent notes, nobody answered them, and not replying is an answer.
     One reply, or a normal week, resets the count on its own because it puts a
     different row in between.
   - NOT the internal/test exclusion the dashboard uses. Mariam, 9 Nov 2026:
     "me and matt should get everything users get". EXCLUDED_PEOPLE and
     EXCLUDED_NAMES keep people out of the numbers and the reader, never out of
     anything a user receives.

   No LIMIT worth speaking of: most of these people are outside their own
   Sunday morning on any given run, and a small limit would fill up with the
   same first few every hour and starve the rest. */
async function usersQuietForWeekly(weekStart, weekEnd, limit = 100, stopAfter = 2) {
  if (!enabled) return [];
  const r = await pool.query(
    `SELECT m.user_id, MAX(u.phone) AS phone
       FROM messages m
       JOIN users u ON u.user_id = m.user_id
      WHERE m.role = 'user'
        AND (m.user_id LIKE 'wa-%' OR COALESCE(NULLIF(TRIM(u.phone), ''), '') <> '')
      GROUP BY m.user_id
     HAVING MAX(m.created_at) < $1::date
        AND NOT EXISTS (SELECT 1 FROM weekly_summaries w
                         WHERE w.user_id = m.user_id AND w.week_start = $1::date)
        AND NOT EXISTS (SELECT 1 FROM weekly_summaries w3
                         WHERE w3.user_id = m.user_id AND w3.created_at > now() - interval '5 days')
        AND NOT EXISTS (SELECT 1 FROM deletion_requests d
                         WHERE d.user_id = m.user_id AND d.status IN ('pending','running'))
        AND NOT EXISTS (SELECT 1 FROM profiles pr
                         WHERE pr.user_id = m.user_id AND (pr.profile->>'checkinOptIn') = 'false')
        /* Two silent notes in a row means stop, but only notes that ARRIVED
           count (Mariam, 14 Oct). From 27 Sep to 11 Oct the WhatsApp account
           could not be billed and almost every weekly failed, yet the rows
           were written, so 22 quiet people were about to be dropped without
           ever receiving one. A note counts once Meta reported it delivered
           or read within a week of the row being written. */
        AND (SELECT COUNT(*) FROM (
               SELECT w2.stats, w2.created_at FROM weekly_summaries w2
                WHERE w2.user_id = m.user_id
                ORDER BY w2.week_start DESC LIMIT $3::int
             ) recent
              WHERE recent.stats->>'silent' = 'true'
                AND EXISTS (SELECT 1 FROM outbound_messages o
                             WHERE o.user_id = m.user_id AND o.kind = 'weekly'
                               AND o.status IN ('delivered','read')
                               AND o.sent_at BETWEEN recent.created_at - interval '1 day'
                                                 AND recent.created_at + interval '7 days')) < $3::int
      ORDER BY MAX(m.created_at) DESC
      LIMIT $2::int`,
    [weekStart, limit, stopAfter]
  );
  return r.rows.map((x) => ({ userId: x.user_id, phone: x.phone || '' }));
}

/* ─── Where everybody is ─────────────────────────────────────────────────────
   Matt: "lets add also country to this also from the phone number prefix and
   state in the USA also based on their phone number that will be a super
   interesting metric to track as well."

   One phone per PERSON, not per row, or somebody holding a website row and a
   WhatsApp row counts twice and the map is wrong by the same 22 people the
   access split was wrong by. The number itself never leaves the server: the
   caller turns it into a country and a state and only those are published. */
async function phonesByPerson() {
  if (!enabled) return [];
  const r = await pool.query(
    `SELECT ${PERSON_KEY} AS person, MAX(NULLIF(phone, '')) AS phone
       FROM users WHERE true${NOT_EXCLUDED} GROUP BY 1`
  );
  return r.rows.filter((x) => x.phone);
}

/* ─── Week on week ───────────────────────────────────────────────────────────
   Matt: "does it have a WoW % increase across all the metrics we're tracking
   which i think for sure we should be doing".

   Everything else in getMetrics is either cumulative or a single 7-day window,
   and neither answers "was this week better than last". This returns both
   windows so the comparison is computed once, here, against the same
   de-duplicated definitions the totals use, rather than by whoever renders it.

   Windows are the last 7 days and the 7 before that. Deliberately rolling
   rather than calendar weeks: the post can then run on any day and still
   compare like with like.                                                    */
async function getWeekOverWeek() {
  if (!enabled) return null;
  const person = `LOWER(COALESCE(NULLIF(u.email, ''), NULLIF(u.phone, ''), u.user_id))`;

  const r = await pool.query(`
    WITH win AS (SELECT now()::date - 7 AS this_start, now()::date - 14 AS prev_start)
    SELECT
      /* new people */
      (SELECT COUNT(*)::int FROM (
         SELECT ${PERSON_KEY} AS p, MIN(signup_date) AS f FROM users WHERE true${NOT_EXCLUDED} GROUP BY 1) s, win
       WHERE s.f::date > win.this_start)                                    AS signups_now,
      (SELECT COUNT(*)::int FROM (
         SELECT ${PERSON_KEY} AS p, MIN(signup_date) AS f FROM users WHERE true${NOT_EXCLUDED} GROUP BY 1) s, win
       WHERE s.f::date > win.prev_start AND s.f::date <= win.this_start)     AS signups_prev,

      /* people who actually turned up */
      (SELECT COUNT(DISTINCT ${person})::int FROM activity_days a
         JOIN users u ON u.user_id = a.user_id, win
       WHERE true${NOT_EXCLUDED_U} AND a.day > win.this_start)                                        AS people_now,
      (SELECT COUNT(DISTINCT ${person})::int FROM activity_days a
         JOIN users u ON u.user_id = a.user_id, win
       WHERE true${NOT_EXCLUDED_U} AND a.day > win.prev_start AND a.day <= win.this_start)            AS people_prev,

      /* days somebody showed up, the north-star input */
      (SELECT COUNT(*)::int FROM (
         SELECT DISTINCT ${person} AS p, a.day FROM activity_days a
           JOIN users u ON u.user_id = a.user_id, win
         WHERE true${NOT_EXCLUDED_U} AND a.day > win.this_start) d)                                   AS days_now,
      (SELECT COUNT(*)::int FROM (
         SELECT DISTINCT ${person} AS p, a.day FROM activity_days a
           JOIN users u ON u.user_id = a.user_id, win
         WHERE true${NOT_EXCLUDED_U} AND a.day > win.prev_start AND a.day <= win.this_start) d)       AS days_prev,

      /* messages */
      (SELECT COALESCE(SUM(a.messages), 0)::int FROM activity_days a
         JOIN users u ON u.user_id = a.user_id, win
       WHERE true${NOT_EXCLUDED_U} AND a.day > win.this_start)                                        AS messages_now,
      (SELECT COALESCE(SUM(a.messages), 0)::int FROM activity_days a
         JOIN users u ON u.user_id = a.user_id, win
       WHERE true${NOT_EXCLUDED_U} AND a.day > win.prev_start AND a.day <= win.this_start)            AS messages_prev
  `);
  return r.rows[0];
}

/* ─── Money that actually moved ──────────────────────────────────────────────
   Read from account_events, which the Stripe webhook appends to, rather than
   from Stripe directly: this is the record of what we were told and acted on,
   and it survives a Stripe outage.

   Deliberately separate from anything counting trials. Matt asked to track
   "sales" where the card has gone through but the payment has not, and the DRM
   Zapier alert already made the mistake of printing a $0 trial as a sale. These
   two numbers must never be added together or share a label.                 */
async function getCollected() {
  if (!enabled) return { allTimeCents: 0, last7dCents: 0, payments: 0 };
  const r = await pool.query(`
    SELECT
      COALESCE(SUM((detail->>'amount')::bigint), 0)::bigint AS all_time_cents,
      COALESCE(SUM((detail->>'amount')::bigint)
               FILTER (WHERE created_at > now() - interval '7 days'), 0)::bigint AS last_7d_cents,
      COUNT(*)::int AS payments
    FROM account_events
    WHERE event = 'payment_succeeded'
      AND detail->>'amount' ~ '^[0-9]+$'`);
  const row = r.rows[0] || {};
  return {
    allTimeCents: Number(row.all_time_cents || 0),
    last7dCents: Number(row.last_7d_cents || 0),
    payments: Number(row.payments || 0),
  };
}

/* ─── Reading real conversations (the admin viewer) ──────────────────────────
   Matt asked for somewhere he can read the actual threads while the first users
   are on the product, so he can feel how the sponsor is landing and adjust the
   prompt from what he sees. He was doing this in Instagram DMs before.

   Both functions group on PERSON_KEY rather than user_id, and that is the whole
   point. One human signs up on the web and again on WhatsApp, so they hold two
   user_id rows. Listing by user_id would show the same person twice, each with
   half their conversation, which is exactly the wrong thing to hand someone who
   is trying to read a thread from the first message forward.                  */

// The list: one row per person, newest conversation first. No message content.
async function listConversations(limit = 200) {
  if (!enabled) return [];
  const r = await pool.query(
    `WITH u AS (
       SELECT user_id, ${PERSON_KEY} AS person, name, access FROM users
     ), m AS (
       SELECT user_id, COUNT(*)::int AS n,
              MIN(created_at) AS first_at, MAX(created_at) AS last_at
       FROM messages GROUP BY user_id
     )
     SELECT u.person,
            MAX(u.name)   AS name,
            MAX(u.access) AS access,
            COALESCE(SUM(m.n), 0)::int AS messages,
            MIN(m.first_at) AS first_at,
            MAX(m.last_at)  AS last_at
     FROM u LEFT JOIN m ON m.user_id = u.user_id
     WHERE true${notExcluded('u.person')}
     GROUP BY u.person
     HAVING COALESCE(SUM(m.n), 0) > 0
     ORDER BY MAX(m.last_at) DESC NULLS LAST
     LIMIT $1`,
    [limit]
  );
  return r.rows;
}

/* One person's whole conversation, oldest first, across every user_id they
   hold. No limit: "from the first message through to where they're at" was the
   ask, so a 40-message window would answer a different question. */
async function getFullThread(person) {
  if (!enabled || !person) return null;
  const r = await pool.query(
    `SELECT role, content, created_at, medium
     FROM messages
     WHERE user_id IN (SELECT user_id FROM users WHERE ${PERSON_KEY} = $1${NOT_EXCLUDED})
     ORDER BY created_at ASC, id ASC`,
    [person]
  );
  return decryptRows(r.rows);
}

module.exports = {
  listConversations, getFullThread, getWeekOverWeek, getCollected, phonesByPerson,
  getLastMessageAt, recentVoiceReplies, meetingReports, meetingChecks, addMeetingCheck, getWeeklyReviewStats,
  getSteps, saveSteps, stepMetrics,
  enabled, init, upsertUser, recordActivity, getMetrics, getBreakdowns, getSignupSources, getUsageByGroup,
  recordVisit, getSiteVisitRows,
  recordSpend, isTeamUser, getSpend, SPEND_SOURCES,
  // Exported so the Slack alerts label a signup's source with the SAME rule the
  // dashboard groups on. Two implementations would eventually disagree.
  resolveSource, sourcePhrase, pageLabel,
  saveProfile, getProfile, appendMessages, getHistory, stampTime, findPersonId,
  recordEvent, getEvents, hasEvent, recentReactions, ping, inboundSilence, accessExpiringSoon,
  stripeEventProcessed, markStripeEventProcessed,
  clearConversation, getPersonStats,
  createLinkCode, claimLinkCode,
  purgeUserData, findAllIdentities,
  quietCheckinCandidates, betaAccessRoster,
  retentionCandidates, purgeMessagesOnly,
  requestDeletion, getDeletionRequest, cancelDeletion,
  claimDueDeletion, markDeletionDone, releaseStaleDeletions,
  clearProfileField,
  getOrCreateSettingsToken, resolveSettingsToken,
  recordOutbound, outboundOwner, applyMessageStatus, noteSettingsOpen,
  planFollowup, claimDueFollowups, rescheduleFollowup, finishFollowup, followupGuards,
  linkSubscription, findByStripeCustomer, getUser, setAccess, setPersonAccessFromPaid,
  findByEmailOrPhone, getMemory, saveMemory, renameInMemory, getAgedOutMessages, redeemBetaCode, getBetaCode, getPlanFacts, logAdminAccess,
  getWeekMessages, getWeekActivity, saveWeeklySummary, getWeeklySummary,
  listWeeklySummaries, markWeeklyDelivered, usersDueForWeekly, usersQuietForWeekly,
};
