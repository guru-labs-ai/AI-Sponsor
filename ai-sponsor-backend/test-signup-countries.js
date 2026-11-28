/* Offline tests: AI Sponsor is not open to new numbers from Africa or Iran
   (Matt, 28 Nov 2026; signup-countries.js).

   Run: node test-signup-countries.js
*/

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const sc = require('./signup-countries');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('African and Iranian numbers are closed, in every form the code sees them', () => {
  const cases = {
    '+254712345678': 'Kenya',
    'whatsapp:+254712345678': 'Kenya',
    'wa-+27821234567': 'South Africa',
    '+201001234567': 'Egypt',
    '+212612345678': 'Morocco',
    '+2348031234567': 'Nigeria',
    '+233241234567': 'Ghana',
    '+251911234567': 'Ethiopia',
    '+2302512345': 'Mauritius',
    '+2481234567': 'Seychelles',
    '+2917123456': 'Eritrea',
    '+989121234567': 'Iran',
    '00989121234567': 'Iran',
    '+98 912 123 4567': 'Iran',
  };
  for (const [phone, country] of Object.entries(cases)) {
    assert.strictEqual(sc.closedCountry(phone), country, phone);
  }
});

test('everyone else stays open, including codes that look close', () => {
  for (const phone of [
    '+12035550123', 'whatsapp:+12035550123', // US
    '+14165550123', // Canada
    '+12645551234', // Anguilla, +1 264, not Namibia
    '+447700900123', // UK
    '+262692123456', // Réunion / Mayotte (France)
    '+290 22123', // Saint Helena
    '+2975601234', // Aruba
    '+299321000', // Greenland
    '+905321234567', // Turkey
    '+919812345678', // India
    '+923001234567', // Pakistan
    '+93701234567', // Afghanistan
    '+9647701234567', // Iraq
    '+995598785151', // Georgia
    '+4915112345678', // Germany
    '+85291234567', // Hong Kong
  ]) {
    assert.strictEqual(sc.closedCountry(phone), null, phone);
  }
});

test('a number typed without its code is never guessed at', () => {
  assert.strictEqual(sc.closedCountry('2035550123'), null, 'a US number, not Egypt');
  assert.strictEqual(sc.closedCountry('0712345678'), null);
  assert.strictEqual(sc.closedCountry(''), null);
  assert.strictEqual(sc.closedCountry(null), null);
});

test('the code picked on the registration page counts on its own', () => {
  assert.strictEqual(sc.closedCountry('0712345678', '254'), 'Kenya');
  assert.strictEqual(sc.closedCountry('+12035550123', '+98'), 'Iran');
  assert.strictEqual(sc.closedCountry('+254712345678', '1'), 'Kenya', 'the number still counts');
  assert.strictEqual(sc.closedCountry('2035550123', '1'), null);
});

test('54 African countries plus Iran, nothing else', () => {
  const names = Object.values(sc.CLOSED);
  assert.strictEqual(names.length, 55);
  assert.strictEqual(new Set(names).size, 55, 'no country twice');
  assert.ok(names.includes('Iran'));
});

test('the message', () => {
  assert.strictEqual(sc.MESSAGE, "Sorry, AI Sponsor isn't available in your country yet.");
});

test('WhatsApp tells each number once', () => {
  sc._reset();
  assert.strictEqual(sc.firstTurnAway('wa-+254712345678'), true);
  assert.strictEqual(sc.firstTurnAway('wa-+254712345678'), false);
  assert.strictEqual(sc.firstTurnAway('wa-+989121234567'), true);
});

const root = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'ai-sponsor-registration.html'), 'utf8');

test('the registration page has exactly the same list', () => {
  const m = page.match(/const SIGNUP_CLOSED_CC = \[([\s\S]*?)\];/);
  assert.ok(m, 'list found on the page');
  const pageCodes = m[1].match(/'(\d+)'/g).map((s) => s.replace(/'/g, '')).sort();
  assert.deepStrictEqual(pageCodes, Object.keys(sc.CLOSED).sort());
});

test('the page stops them at the phone step, with the same words, before the length check', () => {
  const v = page.slice(page.indexOf('function validate(n){'));
  const stop = v.indexOf('SIGNUP_CLOSED_CC.includes(cc)');
  assert.ok(stop > 0, 'checked in validate()');
  assert.ok(stop < v.indexOf('const invalid = '), 'before the length check');
  assert.ok(v.slice(stop, stop + 300).includes(sc.MESSAGE), 'same message as WhatsApp');
});

const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const wa = fs.readFileSync(path.join(__dirname, 'whatsapp.js'), 'utf8');

test('/register refuses before anything is written, and lets known people through', () => {
  const r = server.slice(server.indexOf("app.post('/register'"));
  const check = r.indexOf('signupCountries.closedCountry(');
  assert.ok(check > 0);
  assert.ok(check < r.indexOf('ghl.registerContact('), 'before the CRM');
  assert.ok(check < r.indexOf('db.recordEvent('), 'before our own store');
  const block = r.slice(check, check + 700);
  assert.ok(/findPersonId\(\{ email: b\.email \}\)/.test(block), 'same email = existing person');
  assert.ok(/getUser\('wa-'/.test(block), 'their WhatsApp identity = existing person');
  assert.ok(/status\(403\)/.test(block));
});

test('WhatsApp: only numbers with no account, before the access gate and before they are saved', () => {
  const h = wa.slice(wa.indexOf('async function handleIncomingMessage('));
  const check = h.indexOf('signupCountries.closedCountry(fromPhone)');
  assert.ok(check > 0);
  assert.ok(check < h.indexOf('access.accessState('), 'before the access gate');
  assert.ok(check < h.indexOf('captureWhatsAppUser('), 'before they are saved');
  assert.ok(check < h.indexOf('getSponsorReply('), 'before any sponsor reply');
  const block = h.slice(check, check + 700);
  assert.ok(/const member = await db\.getUser\(userId\)\.catch\(\(\) => 'unknown'\)/.test(block), 'members and unreadable lookups go through');
  assert.ok(/firstTurnAway\(userId\)/.test(block), 'told once');
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ok  ${name}`);
    } catch (e) {
      failed++;
      console.log(`  FAIL ${name}\n       ${e.message}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
