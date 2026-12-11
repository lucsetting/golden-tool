// Runs index.ts locally (needs deno) against a stand-in for Resend and for the database, and checks each case.
// Usage: node supabase/functions/digistore-ipn/test.mjs   -> prints "ipn test OK", "lead test OK" (sacred-lead) and
// "library-account test OK" (at the end) or throws.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PASS = 'local-test-passphrase'
const calls = [] // every request the function makes: { method, path, headers, body }
let resendStatus = 200
let resendBody = '{}'
// The stand-in sacred_leads (Leads saved from /thrive by sacred-lead): email -> name. Looking up DB_DOWN fails like a database error;
// so does saving WRITE_DOWN as a Comprador da Library.
const DB_DOWN = 'dbdown@example.com'
const WRITE_DOWN = 'writedown@example.com'
const LEADS = { 'lead@example.com': 'Mary Ann', [WRITE_DOWN]: 'Wes' }
// The stand-in library_buyers: email -> row. An update (PATCH) changes the row of its email, if there is one, and returns
// it; an insert (POST) adds a row (with ignore-duplicates, never over one that is there). The database error of WRITE_DOWN
// quotes the address, as a real one can.
const BUYERS = {}
const pick = (row) => row && [row.name, row.source, row.order_id, row.status]
const sha256 = (s) => createHash('sha256').update(s).digest('hex')
const stub = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c)).on('end', () => {
    calls.push({ method: req.method, path: req.url, headers: req.headers, body: JSON.parse(raw || 'null') })
    const json = { 'content-type': 'application/json' }
    const u = new URL(req.url, 'http://x')
    if (req.method === 'GET' && u.pathname === '/rest/v1/sacred_leads') {
      const email = (u.searchParams.get('email') ?? '').replace(/^eq\./, '')
      if (email === DB_DOWN) return res.writeHead(500, json).end('{"message":"stand-in database down"}')
      return res.writeHead(200, json).end(JSON.stringify(email in LEADS ? [{ name: LEADS[email] }] : []))
    }
    if (u.pathname === '/rest/v1/library_buyers') {
      const body = JSON.parse(raw || '{}')
      const email = req.method === 'PATCH' ? (u.searchParams.get('email') ?? '').replace(/^eq\./, '') : body.email
      if (email === WRITE_DOWN) return res.writeHead(500, json).end(`{"message":"stand-in database down for ${email}"}`)
      if (req.method === 'PATCH') return res.writeHead(200, json).end(JSON.stringify(email in BUYERS ? [Object.assign(BUYERS[email], body)] : []))
      if (!(email in BUYERS && /ignore-duplicates/.test(req.headers.prefer ?? ''))) BUYERS[email] = { status: 'active', ...BUYERS[email], ...body }
    }
    res.writeHead(req.url === '/emails' ? resendStatus : 201, json).end(req.url === '/emails' ? resendBody : '{}')
  })
})
await new Promise((r) => stub.listen(0, '127.0.0.1', r))
const stubUrl = `http://127.0.0.1:${stub.address().port}`

const fn = spawn('deno', ['run', '--allow-net', '--allow-env', join(dirname(fileURLToPath(import.meta.url)), 'index.ts')], {
  env: {
    ...process.env, DENO_NO_PACKAGE_JSON: '1', DIGISTORE_IPN_PASSPHRASE: PASS, RESEND_API_KEY: 'test-key', SACRED_TEST_RESEND_API_KEY: 'sacred-key', RESEND_API_URL: `${stubUrl}/emails`,
    SUPABASE_URL: stubUrl, SUPABASE_SERVICE_ROLE_KEY: 'test-role', DIGISTORE_PRODUCT_MAP: '{"777":"app"}',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let out = ''
fn.stdout.on('data', (d) => (out += d)); fn.stderr.on('data', (d) => (out += d))
const url = 'http://127.0.0.1:8000/'
for (let i = 0; ; i++) {
  try { await fetch(url); break } catch { if (i > 100) throw new Error(`function did not start:\n${out}`); await new Promise((r) => setTimeout(r, 200)) }
}

async function ipn(fields, { signed = true } = {}) {
  let s = ''
  for (const k of Object.keys(fields).sort()) if (fields[k] !== '') s += `${k}=${fields[k]}${PASS}`
  const sha_sign = signed ? createHash('sha512').update(s).digest('hex').toUpperCase() : 'WRONG'
  calls.length = 0
  const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ ...fields, sha_sign }) })
  return {
    status: res.status, text: await res.text(), emails: calls.filter((c) => c.path === '/emails'),
    db: calls.filter((c) => c.path !== '/emails' && c.method !== 'GET'), // writes
    lookups: calls.filter((c) => c.method === 'GET' && c.path.startsWith('/rest/v1/sacred_leads')),
  }
}
const sale = { event: 'on_payment', email: 'Buyer@Example.com', order_id: 'ORDER1', product_id: '1', product_name: 'Golden Tool', address_first_name: '<b>Ann', api_mode: 'test' }

try {
  let r = await ipn(sale, { signed: false })
  assert.equal(r.status, 403); assert.equal(r.emails.length, 0)

  r = await ipn({ event: 'connection_test' })
  assert.deepEqual([r.status, r.text], [200, 'OK'])

  // The app itself, bought by someone who is not a Lead: the Golden Tool email to the buyer, nothing written.
  r = await ipn(sale)
  assert.deepEqual([r.status, r.text, r.emails.length, r.db.length, r.lookups.length], [200, 'OK', 1, 0, 1])
  const m = r.emails[0]
  assert.deepEqual(m.body.to, ['buyer@example.com'])
  assert.equal(m.headers['idempotency-key'], 'access-ORDER1')
  // Golden Tool sends with its own Resend key from its own domain; replies still go to office@nevian.io.
  assert.equal(m.headers.authorization, 'Bearer test-key')
  assert.equal(m.body.from, 'Golden Tool <office@thegoldentool.us>')
  assert.equal(m.body.reply_to, 'office@nevian.io')
  assert.equal(m.body.subject, 'Your Golden Tool access')
  for (const part of [m.body.text, m.body.html]) assert.match(part, /Golden Tool is a product of Nevian Enterprise LLC/)
  assert.match(m.body.html, /href="https:\/\/app\.thegoldentool\.us\/"/)
  assert.match(m.body.text, /https:\/\/app\.thegoldentool\.us\//)
  assert.match(m.body.html, /buyer@example\.com/)
  assert.ok(!m.body.html.includes('<b>Ann') && m.body.html.includes('&#60;b&#62;Ann'), 'the buyer name is escaped in the HTML')

  // A Lead of The Sacred Test pays with the email given at /thrive: the E-mail da Library, from The Sacred Test with its own key.
  // The Lead is looked up with the service role. The name is the Lead's, not the checkout's. Nothing of Nevian, Golden Tool or the company.
  r = await ipn({ ...sale, email: 'lead@example.com', order_id: 'ORDER2' })
  assert.deepEqual([r.status, r.text, r.emails.length, r.lookups.length], [200, 'OK', 1, 1])
  assert.equal(r.lookups[0].headers.authorization, 'Bearer test-role')
  // The Lead becomes a Comprador da Library with the Lead's name, active, from a Lead. One row per email: Digistore24
  // calling again never makes a second one.
  assert.deepEqual(pick(BUYERS['lead@example.com']), ['Mary Ann', 'lead', 'ORDER2', 'active'])
  assert.ok(r.db.every((w) => w.headers.authorization === 'Bearer test-role'))
  // And a Link de senha: in the database only the SHA-256 of the token that the email carries.
  const saved = r.db.find((w) => w.path === '/rest/v1/library_password_links')
  assert.equal(saved.method, 'POST')
  assert.deepEqual(Object.keys(saved.body).sort(), ['email', 'token_hash'])
  assert.equal(saved.body.email, 'lead@example.com')
  const lib = r.emails[0]
  assert.deepEqual(lib.body.to, ['lead@example.com'])
  assert.equal(lib.headers.authorization, 'Bearer sacred-key')
  assert.equal(lib.headers['idempotency-key'], 'library-ORDER2')
  assert.equal(lib.body.from, 'The Sacred Test <support@thesacredtest.com>')
  assert.equal(lib.body.reply_to, 'support@thesacredtest.com')
  assert.equal(lib.body.subject, 'Your Library is ready')
  // The button opens "Create your password" with the token only: never the name or the email in the address.
  const token = (lib.body.text.match(/https:\/\/thesacredtest\.com\/app\/welcome\/#link=([A-Za-z0-9_-]+)\s/) ?? [])[1]
  assert.ok(token, 'the Link de senha in the text')
  assert.equal(Buffer.from(token, 'base64url').length, 32, '32 random bytes')
  assert.equal(saved.body.token_hash, sha256(token))
  const link = `https://thesacredtest.com/app/welcome/#link=${token}`
  assert.equal(lib.body.html.split(`href="${link}"`).length - 1, 2, 'a button and a plain link to the Link de senha')
  assert.match(lib.body.html, />Create my password</)
  for (const part of [lib.body.text, lib.body.html]) assert.doesNotMatch(part, /#name=|email=|No password/)
  for (const part of [lib.body.text, lib.body.html]) assert.match(part, /Hi Mary Ann,/)
  for (const part of [lib.body.subject, lib.body.text, lib.body.html, lib.body.from, lib.body.reply_to]) assert.doesNotMatch(part, /nevian/i)
  for (const part of [lib.body.text, lib.body.html]) assert.doesNotMatch(part, /golden tool|LLC|Cheyenne/i)

  // Capitals and spaces around the email at checkout still find the Lead.
  r = await ipn({ ...sale, email: '  LEAD@Example.COM ', order_id: 'ORDER3' })
  assert.deepEqual([r.status, r.emails.length, r.emails[0].headers['idempotency-key']], [200, 1, 'library-ORDER3'])
  assert.deepEqual(r.emails[0].body.to, ['lead@example.com'])
  assert.deepEqual(Object.keys(BUYERS), ['lead@example.com'])
  assert.deepEqual(pick(BUYERS['lead@example.com']), ['Mary Ann', 'lead', 'ORDER3', 'active'])
  assert.ok(!r.emails[0].body.text.includes(token), 'each email carries a new Link de senha')

  // Saving the Comprador da Library fails: not OK (Digistore24 calls again), no Link de senha, no email.
  r = await ipn({ ...sale, email: WRITE_DOWN, order_id: 'ORDER5' })
  assert.deepEqual([r.status, r.text, r.emails.length, r.db.length], [500, 'DB error', 0, 1])

  // The lookup fails: not OK (Digistore24 calls again) and no email at all, not even the Golden Tool one.
  r = await ipn({ ...sale, email: DB_DOWN, order_id: 'ORDER4' })
  assert.deepEqual([r.status, r.text, r.emails.length], [500, 'DB error', 0])

  // An add-on in the same order: an entitlement, no second email.
  r = await ipn({ ...sale, product_id: '2', product_name: 'Golden Freedom' })
  assert.deepEqual([r.status, r.emails.length, r.db.length], [200, 0, 1])
  assert.deepEqual(r.db[0].body, { email: 'buyer@example.com', product: 'debts', order_id: 'ORDER1', status: 'active' })
  r = await ipn({ ...sale, event: 'on_refund', product_id: '2', product_name: 'Golden Freedom' })
  assert.equal(r.db[0].body.status, 'refunded')

  // Unlimited Access (sold as an upsell): an entitlement that ends the 365-day limit.
  r = await ipn({ ...sale, product_id: '3', product_name: 'AddOn - Unlimited Access' })
  assert.deepEqual([r.status, r.emails.length, r.db.length], [200, 0, 1])
  assert.equal(r.db[0].body.product, 'lifetime')

  // A refund of the app bought by a Comprador da Library closes the Library: their row turns refunded, by an update
  // (never an insert). No email.
  assert.equal(BUYERS['lead@example.com'].status, 'active')
  r = await ipn({ ...sale, event: 'on_refund', email: 'Lead@Example.com', order_id: 'ORDER2' })
  assert.deepEqual([r.status, r.text, r.emails.length, r.db.length], [200, 'OK', 0, 1])
  const refund = r.db[0]
  const ru = new URL(refund.path, 'http://x')
  assert.deepEqual([refund.method, ru.pathname, ru.searchParams.get('email')], ['PATCH', '/rest/v1/library_buyers', 'eq.lead@example.com'])
  assert.equal(refund.headers.authorization, 'Bearer test-role')
  assert.deepEqual(Object.keys(refund.body).sort(), ['status', 'updated_at'])
  assert.equal(BUYERS['lead@example.com'].status, 'refunded')
  // A chargeback or a missed payment the same way.
  for (const event of ['on_chargeback', 'on_payment_missed']) {
    BUYERS['lead@example.com'].status = 'active'
    r = await ipn({ ...sale, event, email: 'lead@example.com', order_id: 'ORDER2' })
    assert.deepEqual([r.status, r.text, r.emails.length, r.db.map((w) => [w.method, w.body.status])], [200, 'OK', 0, [['PATCH', 'refunded']]], event)
    assert.equal(BUYERS['lead@example.com'].status, 'refunded', event)
  }
  // A direct Golden Tool purchase has no Comprador da Library: the update reaches no row and creates none.
  r = await ipn({ ...sale, event: 'on_refund' })
  assert.deepEqual([r.status, r.text, r.emails.length, r.db.map((w) => w.method)], [200, 'OK', 0, ['PATCH']])
  assert.ok(!('buyer@example.com' in BUYERS))
  // The update fails: not OK, so Digistore24 calls again.
  r = await ipn({ ...sale, event: 'on_chargeback', email: WRITE_DOWN, order_id: 'ORDER6' })
  assert.deepEqual([r.status, r.text, r.emails.length], [500, 'DB error', 0])

  // The refunded Lead buys again: the Library opens again, with a new E-mail da Library.
  r = await ipn({ ...sale, email: 'lead@example.com', order_id: 'ORDER7' })
  assert.deepEqual([r.status, r.text, r.emails.length, r.emails[0].headers['idempotency-key']], [200, 'OK', 1, 'library-ORDER7'])
  assert.deepEqual(pick(BUYERS['lead@example.com']), ['Mary Ann', 'lead', 'ORDER7', 'active'])
  // An imported Comprador da Library who is also a Lead buys: the row keeps where it came from.
  BUYERS['ida@example.com'] = { email: 'ida@example.com', name: 'Ida', source: 'import', order_id: null, status: 'refunded' }
  LEADS['ida@example.com'] = 'Ida Mae'
  r = await ipn({ ...sale, email: 'ida@example.com', order_id: 'ORDER8' })
  assert.deepEqual([r.status, r.emails.length], [200, 1])
  assert.deepEqual(pick(BUYERS['ida@example.com']), ['Ida Mae', 'import', 'ORDER8', 'active'])

  // A product that is not ours: accepted, nothing done.
  r = await ipn({ ...sale, product_name: 'Some other product' })
  assert.deepEqual([r.status, r.emails.length, r.db.length], [200, 0, 0])

  // A product id in DIGISTORE_PRODUCT_MAP wins over the name.
  r = await ipn({ ...sale, product_id: '777', product_name: 'Renamed product' })
  assert.equal(r.emails.length, 1)

  // The email service is down or refuses the key: not OK, so Digistore24 calls again. It refuses the message: OK, calling again cannot help.
  for (resendStatus of [500, 401]) assert.equal((await ipn(sale)).status, 500)
  resendStatus = 422
  assert.equal((await ipn(sale)).status, 200)
  // The order's idempotency key was already used with another message (Digistore24 calls again after the Lead changed their
  // name at /thrive): the first email went out and calling again cannot change that. OK, logged, for both emails.
  resendStatus = 409
  resendBody = '{"statusCode":409,"name":"invalid_idempotent_request","message":"Same idempotency key used with a different request payload."}'
  for (const [fields, key] of [[sale, 'access-ORDER1'], [{ ...sale, email: 'lead@example.com', order_id: 'ORDER2' }, 'library-ORDER2']]) {
    r = await ipn(fields)
    assert.deepEqual([r.status, r.text, r.emails.length, r.emails[0].headers['idempotency-key']], [200, 'OK', 1, key])
  }
  // A 409 because the first call with that key is still sending: it may yet fail, so Digistore24 must call again.
  resendBody = '{"statusCode":409,"name":"concurrent_idempotent_requests","message":"Same idempotency key used while original request is still in progress."}'
  assert.equal((await ipn(sale)).status, 500)
  // Resend's answer can quote the address: the log never has it.
  resendStatus = 422
  resendBody = '{"statusCode":422,"message":"Invalid `to` field: lead@example.com"}'
  assert.equal((await ipn({ ...sale, email: 'lead@example.com', order_id: 'ORDER9' })).status, 200)
  resendStatus = 200
  resendBody = '{}'

  // The log says which email went out, and the order, never the address.
  await new Promise((r) => setTimeout(r, 300)) // the function's last lines reach `out` a moment after its answers
  assert.match(out, /email=golden_tool sent order=ORDER1 /)
  assert.match(out, /email=library sent order=ORDER2 /)
  assert.match(out, /email failed email=library order=ORDER2 retry=false: 409/)
  assert.match(out, /ipn on_payment_missed for the app itself -> Comprador da Library refunded order=ORDER2/)
  assert.match(out, /ipn on_refund for the app itself -> no Comprador da Library, nothing to change order=ORDER1/)
  assert.match(out, /ipn db error event=on_chargeback order=ORDER6: stand-in database down for <email>/)
  assert.match(out, /email failed email=library order=ORDER9 retry=false: 422 .*Invalid `to` field: <email>/)
  assert.doesNotMatch(out, /example\.com/i)
  assert.ok(!out.includes(token), 'never the Link de senha in the log')

  console.log('ipn test OK')
} catch (e) {
  console.error(out)
  throw e
} finally {
  fn.kill(); stub.close()
}

// sacred-lead (../sacred-lead/index.ts): the Lead from /thrive. Its own stand-in for the database and its own port, so it runs apart from the IPN cases.
{
  const writes = [] // every request the function makes to the database: { path, headers, body }
  let dbStatus = 201
  const db = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c)).on('end', () => {
      writes.push({ path: req.url, headers: req.headers, body: JSON.parse(raw || 'null') })
      res.writeHead(dbStatus, { 'content-type': 'application/json' }).end('{}')
    })
  })
  await new Promise((r) => db.listen(0, '127.0.0.1', r))
  // Deno.serve listens on 8000 like the IPN function; the wrapper moves it to 8001 without touching index.ts.
  const leadFile = join(dirname(fileURLToPath(import.meta.url)), '..', 'sacred-lead', 'index.ts')
  const lead = spawn('deno', ['eval', '--ext=ts', `const s = Deno.serve; (Deno as any).serve = (h: any) => s({ port: 8001 }, h); await import(${JSON.stringify(`file://${leadFile}`)})`], {
    env: { ...process.env, DENO_NO_PACKAGE_JSON: '1', SUPABASE_URL: `http://127.0.0.1:${db.address().port}`, SUPABASE_SERVICE_ROLE_KEY: 'test-role' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let leadOut = ''
  lead.stdout.on('data', (d) => (leadOut += d)); lead.stderr.on('data', (d) => (leadOut += d))
  const leadUrl = 'http://127.0.0.1:8001/'
  for (let i = 0; ; i++) {
    try { await fetch(leadUrl); break } catch { if (i > 100) throw new Error(`sacred-lead did not start:\n${leadOut}`); await new Promise((r) => setTimeout(r, 200)) }
  }
  // What /thrive sends (sendLead): a text body with the JSON, as a beacon.
  async function send(body, method = 'POST', origin = 'https://thesacredtest.com') {
    writes.length = 0
    const res = await fetch(leadUrl, { method, body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined, headers: { 'content-type': 'text/plain;charset=UTF-8', origin } })
    return { status: res.status, cors: res.headers.get('access-control-allow-origin'), vary: res.headers.get('vary'), writes: [...writes] }
  }
  const thrive = {
    funnel: 'flourish_en', email: '  Lead@Example.COM ', name: 'Ann', answers: [7, 2, 1], balance: 7, unlocked: ['a'],
    tracking: { utm_source: 'FB', fbclid: 'abc' }, lang: 'en-US', tz: 'America/New_York', page: '/thrive/',
  }
  try {
    // Saved: email in lowercase without the spaces, the name, the time. The quiz, tracking and anything else are dropped.
    let r = await send(thrive)
    assert.deepEqual([r.status, r.cors, r.vary, r.writes.length], [204, 'https://thesacredtest.com', 'Origin', 1])
    const w = r.writes[0]
    const u = new URL(w.path, 'http://x')
    assert.equal(u.pathname, '/rest/v1/sacred_leads')
    assert.equal(u.searchParams.get('on_conflict'), 'email')
    assert.match(w.headers.prefer, /resolution=merge-duplicates/)
    assert.equal(w.headers.authorization, 'Bearer test-role')
    assert.deepEqual(Object.keys(w.body).sort(), ['email', 'name', 'updated_at'])
    assert.deepEqual([w.body.email, w.body.name], ['lead@example.com', 'Ann'])
    assert.ok(Math.abs(Date.parse(w.body.updated_at) - Date.now()) < 60_000, 'updated_at is now')

    // Only /thrive on thesacredtest.com (or www) may read the answer; another site's page gets no CORS header.
    assert.equal((await send(thrive, 'POST', 'https://www.thesacredtest.com')).cors, 'https://www.thesacredtest.com')
    r = await send(thrive, 'POST', 'https://other.example')
    assert.deepEqual([r.cors, r.vary], [null, 'Origin'])

    // The same email again: the newer name replaces the old one (upsert on email).
    r = await send({ ...thrive, email: 'lead@example.com', name: 'Annie' })
    assert.deepEqual([r.status, r.writes.length, r.writes[0].body.name, r.writes[0].body.email], [204, 1, 'Annie', 'lead@example.com'])
    assert.match(r.writes[0].headers.prefer, /resolution=merge-duplicates/)

    // The name: the characters the page strips are stripped here too, at most 40 characters (the Library's limit). A missing
    // name is saved empty.
    r = await send({ email: 'lead@example.com', name: ` <b>"Jo&\`${'x'.repeat(80)}` })
    assert.equal(r.status, 204)
    assert.equal(r.writes[0].body.name, `bJo${'x'.repeat(37)}`)
    r = await send({ email: 'lead@example.com' })
    assert.deepEqual([r.status, r.writes[0].body.name], [204, ''])

    // Not a valid email, or not JSON: 400, nothing written.
    for (const bad of [{ ...thrive, email: 'not-an-email' }, { ...thrive, email: 'a@b' }, { ...thrive, email: 'a"b@example.com' }, { ...thrive, email: 42 }, { name: 'Ann' }, 'not json', '[]', 'null']) {
      r = await send(bad)
      assert.deepEqual([r.status, r.writes.length], [400, 0], JSON.stringify(bad))
    }

    // Only POST.
    r = await send(null, 'GET')
    assert.deepEqual([r.status, r.writes.length], [405, 0])

    // The database fails: not 204.
    dbStatus = 500
    r = await send(thrive)
    assert.equal(r.status, 500)
    dbStatus = 201

    console.log('lead test OK')
  } catch (e) {
    console.error(leadOut)
    throw e
  } finally {
    lead.kill(); db.close()
  }
}

// library-account (../library-account/index.ts): the Library's account actions. A stand-in for the database and Supabase Auth
// that keeps what the function writes, on its own port.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex')
  let links // the stand-in library_password_links: { email, token_hash, used_at, created_at }
  let buyers // the stand-in library_buyers: { email, name, status, source, password_set_at }
  let users // the stand-in auth.users: { id, email, password, email_confirm }
  let sessions // the stand-in auth.sessions: { user_id }; their refresh tokens go with them
  let endFails = false // ending the sessions fails like a database error
  let emails // what reached the stand-in Resend: { headers, body }
  const requests = [] // every request the function makes: { method, path, headers, body }
  const paths = new Set() // every "METHOD /path" the function ever called
  const GIL_ID = '6f1c2a4e-1b7d-4c39-9a52-0d8e7f3b2c11'
  function reset() {
    const old = '2026-12-01T12:00:00.000Z' // made at the purchase, days ago
    links = [
      { email: 'mary@example.com', token_hash: sha('mary-link-1'), used_at: null, created_at: old },
      { email: 'mary@example.com', token_hash: sha('mary-link-2'), used_at: null, created_at: old },
      { email: 'joe@example.com', token_hash: sha('joe-link'), used_at: null, created_at: old },
      { email: 'gt@example.com', token_hash: sha('gt-link'), used_at: null, created_at: old },
      { email: 'refunded@example.com', token_hash: sha('refunded-link'), used_at: null, created_at: old },
    ]
    buyers = [
      { email: 'mary@example.com', name: 'Mary', status: 'active', source: 'lead', password_set_at: null },
      { email: 'joe@example.com', name: 'Joe', status: 'active', source: 'import', password_set_at: null },
      { email: 'gt@example.com', name: 'Gil', status: 'active', source: 'lead', password_set_at: null },
      { email: 'refunded@example.com', name: 'Ron', status: 'refunded', source: 'lead', password_set_at: null },
      { email: 'pat@example.com', name: 'Pat', status: 'active', source: 'lead', password_set_at: '2026-12-10T12:00:00.000Z' },
    ]
    emails = []
    // Gil already has an account in the Golden Tool app, with another password.
    users = [{ id: GIL_ID, email: 'gt@example.com', password: 'golden-tool-password', email_confirm: false }]
    // Two sessions on that account: the app's, and one of whoever signed up with Gil's email before he made his password.
    sessions = [{ user_id: GIL_ID }, { user_id: GIL_ID }, { user_id: 'someone-else' }]
  }
  // PostgREST filters as supabase-js sends them: col=eq.value, col=is.null, col=gte.value (ISO times compare as text).
  const matches = (row, params) => [...params].every(([k, v]) => k === 'select' || k === 'on_conflict' || k === 'limit' ||
    (v === 'is.null' ? row[k] === null : v.startsWith('eq.') ? String(row[k]) === v.slice(3) : v.startsWith('gte.') ? String(row[k]) >= v.slice(4) : true))
  const tokenOf = (m) => (m.body.text.match(/https:\/\/thesacredtest\.com\/app\/welcome\/#link=([A-Za-z0-9_-]+)\s/) ?? [])[1]
  let resendStatus = 200
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c)).on('end', () => {
      const body = JSON.parse(raw || 'null')
      requests.push({ method: req.method, path: req.url, headers: req.headers, body })
      const u = new URL(req.url, 'http://x')
      paths.add(`${req.method} ${u.pathname}`)
      const send = (status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(value === undefined ? '' : JSON.stringify(value))
      const table = { '/rest/v1/library_password_links': links, '/rest/v1/library_buyers': buyers }[u.pathname]
      if (table && req.method === 'GET') return send(200, table.filter((row) => matches(row, u.searchParams)))
      if (table && req.method === 'PATCH') { for (const row of table.filter((r) => matches(r, u.searchParams))) Object.assign(row, body); return send(204) }
      if (table === links && req.method === 'POST') { links.push({ used_at: null, created_at: new Date().toISOString(), ...body }); return send(201) }
      if (table === links && req.method === 'DELETE') { links = links.filter((r) => !matches(r, u.searchParams)); return send(204) }
      if (u.pathname === '/emails') { emails.push({ headers: req.headers, body }); return send(resendStatus, {}) }
      if (u.pathname === '/rest/v1/rpc/library_auth_user_id') return send(200, users.find((x) => x.email === body.p_email)?.id ?? null)
      if (u.pathname === '/rest/v1/rpc/library_end_sessions') {
        if (endFails) return send(500, { message: 'stand-in database down' })
        sessions = sessions.filter((x) => x.user_id !== body.p_user_id)
        return send(204)
      }
      if (req.method === 'POST' && u.pathname === '/auth/v1/admin/users') {
        if (users.some((x) => x.email === body.email)) return send(422, { code: 422, error_code: 'email_exists', msg: 'A user with this email address has already been registered' })
        const user = { id: randomUUID(), ...body }
        users.push(user)
        return send(200, user)
      }
      const id = u.pathname.match(/^\/auth\/v1\/admin\/users\/([^/]+)$/)?.[1]
      if (req.method === 'PUT' && id) {
        const user = users.find((x) => x.id === id)
        if (!user) return send(404, { msg: 'User not found' })
        Object.assign(user, body)
        return send(200, user)
      }
      send(404, { message: `stand-in has no ${req.method} ${u.pathname}` })
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'library-account', 'index.ts')
  const fn = spawn('deno', ['eval', '--ext=ts', `const s = Deno.serve; (Deno as any).serve = (h: any) => s({ port: 8002 }, h); await import(${JSON.stringify(`file://${file}`)})`], {
    env: {
      ...process.env, DENO_NO_PACKAGE_JSON: '1', SUPABASE_URL: `http://127.0.0.1:${server.address().port}`, SUPABASE_SERVICE_ROLE_KEY: 'test-role',
      SACRED_TEST_RESEND_API_KEY: 'sacred-key', RESEND_API_URL: `http://127.0.0.1:${server.address().port}/emails`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let fnOut = ''
  fn.stdout.on('data', (d) => (fnOut += d)); fn.stderr.on('data', (d) => (fnOut += d))
  const fnUrl = 'http://127.0.0.1:8002/'
  for (let i = 0; ; i++) {
    try { await fetch(fnUrl); break } catch { if (i > 100) throw new Error(`library-account did not start:\n${fnOut}`); await new Promise((r) => setTimeout(r, 200)) }
  }
  // What the Library sends: a JSON POST from thesacredtest.com.
  const SITE = 'https://thesacredtest.com'
  async function call(body, method = 'POST', origin = SITE) {
    requests.length = 0
    const res = await fetch(fnUrl, { method, body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined, headers: { 'content-type': 'application/json', origin } })
    const text = await res.text()
    return { status: res.status, json: text ? JSON.parse(text) : null, cors: res.headers.get('access-control-allow-origin'), headers: res.headers }
  }
  try {
    reset()
    // The browser asks first (JSON from another origin): allowed only for thesacredtest.com and www, the origin echoed.
    let r = await call(null, 'OPTIONS')
    assert.deepEqual([r.status, r.cors, r.headers.get('vary')], [204, SITE, 'Origin'])
    assert.match(r.headers.get('access-control-allow-headers') ?? '', /content-type/i)
    r = await call(null, 'OPTIONS', 'https://www.thesacredtest.com')
    assert.deepEqual([r.status, r.cors], [204, 'https://www.thesacredtest.com'])
    // Any other site: no CORS header, so its page cannot send the JSON or read an answer.
    for (const origin of ['https://other.example', 'http://thesacredtest.com', 'https://thesacredtest.com.other.example']) {
      r = await call(null, 'OPTIONS', origin)
      assert.deepEqual([r.cors, r.headers.get('vary')], [null, 'Origin'], origin)
      assert.equal((await call({ action: 'link', token: 'mary-link-1' }, 'POST', origin)).cors, null, origin)
    }

    // link: a valid Link de senha gives its email, to fill the "Create your password" screen. Looked up by the token's hash.
    r = await call({ action: 'link', token: 'mary-link-1' })
    assert.deepEqual([r.status, r.json, r.cors], [200, { email: 'mary@example.com' }, SITE])
    assert.ok(requests.some((q) => q.path.includes(`token_hash=eq.${sha('mary-link-1')}`) && q.headers.authorization === 'Bearer test-role'))
    assert.ok(!requests.some((q) => q.path.includes('mary-link-1')), 'never the token itself')
    // An unknown or missing token: invalid.
    for (const token of ['not-a-link', '', undefined, 42]) {
      r = await call({ action: 'link', token })
      assert.deepEqual([r.status, r.json], [404, { error: 'invalid' }], String(token))
    }
    // A refunded Comprador da Library: refused.
    r = await call({ action: 'link', token: 'refunded-link' })
    assert.deepEqual([r.status, r.json], [403, { error: 'refunded' }])

    // set_password: shorter than the project's minimum (6) is refused, nothing changes.
    r = await call({ action: 'set_password', token: 'mary-link-1', password: '12345' })
    assert.deepEqual([r.status, r.json, users.length], [400, { error: 'weak' }, 1])
    assert.equal(links[0].used_at, null)

    // A Comprador da Library without an account: the account is created with the email already confirmed, every link of
    // that email stops working, and the Library can sign in. Other emails' links stay valid.
    r = await call({ action: 'set_password', token: 'mary-link-1', password: 'amen-123' })
    assert.deepEqual([r.status, r.json], [200, { email: 'mary@example.com' }])
    const mary = users.find((x) => x.email === 'mary@example.com')
    assert.deepEqual([mary.password, mary.email_confirm], ['amen-123', true])
    assert.ok(requests.filter((q) => q.path.startsWith('/auth/v1/admin/')).every((q) => q.headers.authorization === 'Bearer test-role'))
    assert.ok(links.filter((l) => l.email === 'mary@example.com').every((l) => l.used_at), 'both of her links are used')
    assert.equal(links.find((l) => l.email === 'joe@example.com').used_at, null)
    assert.ok(Math.abs(Date.parse(buyers[0].password_set_at) - Date.now()) < 60_000, 'password_set_at is now')
    assert.equal(buyers[1].password_set_at, null)
    // Every session of the account ends after the password is set, with the service role.
    const ends = requests.filter((q) => q.path === '/rest/v1/rpc/library_end_sessions')
    assert.deepEqual(ends.map((q) => [q.body, q.headers.authorization]), [[{ p_user_id: mary.id }, 'Bearer test-role']])

    // A used link: link and set_password say so, and the password does not change.
    for (const token of ['mary-link-1', 'mary-link-2']) {
      r = await call({ action: 'link', token })
      assert.deepEqual([r.status, r.json], [410, { error: 'used' }])
      r = await call({ action: 'set_password', token, password: 'someone-else' })
      assert.deepEqual([r.status, r.json], [410, { error: 'used' }])
    }
    assert.equal(mary.password, 'amen-123')
    // Invalid or refunded: no password either.
    r = await call({ action: 'set_password', token: 'not-a-link', password: 'amen-123' })
    assert.deepEqual([r.status, r.json], [404, { error: 'invalid' }])
    r = await call({ action: 'set_password', token: 'refunded-link', password: 'amen-123' })
    assert.deepEqual([r.status, r.json, users.some((x) => x.email === 'refunded@example.com')], [403, { error: 'refunded' }, false])

    // Ending the sessions fails: nothing is marked, so the same link can try again, and then works.
    endFails = true
    r = await call({ action: 'set_password', token: 'gt-link', password: 'library-pass' })
    assert.deepEqual([r.status, r.json], [500, { error: 'server' }])
    assert.deepEqual([links.find((l) => l.email === 'gt@example.com').used_at, buyers[2].password_set_at, sessions.length], [null, null, 3])
    endFails = false

    // Someone who already has an account with the same email (the Golden Tool app): the password changes to the new one,
    // no second account. Every session of that account ends (whoever signed up with the email before the buyer, included);
    // other accounts keep theirs.
    r = await call({ action: 'set_password', token: 'gt-link', password: 'library-pass' })
    assert.deepEqual([r.status, r.json], [200, { email: 'gt@example.com' }])
    assert.deepEqual(sessions, [{ user_id: 'someone-else' }])
    assert.deepEqual(users.filter((x) => x.email === 'gt@example.com').map((x) => [x.id, x.password, x.email_confirm]), [[GIL_ID, 'library-pass', true]])
    assert.ok(!requests.some((q) => q.method === 'POST' && q.path === '/auth/v1/admin/users'), 'no account created')

    // status: what the Library's entry shows after the email. The buyer row decides; the address is trimmed and lowercased.
    reset()
    r = await call({ action: 'status', email: 'pat@example.com' })
    assert.deepEqual([r.status, r.json, r.cors], [200, { state: 'password' }, SITE])
    r = await call({ action: 'status', email: '  PAT@Example.com ' })
    assert.deepEqual([r.status, r.json], [200, { state: 'password' }])
    r = await call({ action: 'status', email: 'nobody@example.com' })
    assert.deepEqual([r.status, r.json], [200, { state: 'not_found' }])
    assert.equal(emails.length, 0, 'no email for either')

    // A Comprador da Library without a password: a new Link de senha goes by email, from The Sacred Test with its own key.
    r = await call({ action: 'status', email: 'Mary@Example.com' })
    assert.deepEqual([r.status, r.json], [200, { state: 'link_sent' }])
    assert.equal(emails.length, 1)
    let sent = emails[0]
    assert.deepEqual(sent.body.to, ['mary@example.com'])
    assert.equal(sent.headers.authorization, 'Bearer sacred-key')
    assert.equal(sent.body.from, 'The Sacred Test <support@thesacredtest.com>')
    assert.equal(sent.body.reply_to, 'support@thesacredtest.com')
    assert.equal(sent.body.subject, 'Create your password')
    for (const part of [sent.body.text, sent.body.html]) assert.match(part, /Hi Mary,/)
    for (const part of [sent.body.subject, sent.body.text, sent.body.html, sent.body.from, sent.body.reply_to]) assert.doesNotMatch(part, /nevian|golden tool|LLC|Cheyenne/i)
    // The button opens "Create your password" with a new token that works; the database keeps only its hash.
    let token = tokenOf(sent)
    assert.equal(sent.body.html.split(`href="https://thesacredtest.com/app/welcome/#link=${token}"`).length - 1, 2, 'a button and a plain link')
    assert.deepEqual(links.filter((l) => l.token_hash === sha(token)).map((l) => [l.email, l.used_at]), [['mary@example.com', null]])
    r = await call({ action: 'link', token })
    assert.deepEqual([r.status, r.json], [200, { email: 'mary@example.com' }])

    // Asking again within 5 minutes: the same answer, no second email, no second link. Other emails are not held back.
    const before = links.length
    for (const again of ['mary@example.com', ' MARY@example.com']) {
      r = await call({ action: 'status', email: again })
      assert.deepEqual([r.status, r.json], [200, { state: 'link_sent' }])
    }
    assert.deepEqual([emails.length, links.length], [1, before])
    r = await call({ action: 'status', email: 'joe@example.com' })
    assert.deepEqual([r.status, r.json, emails.length], [200, { state: 'link_sent' }, 2])
    // 5 minutes later, another email with another link; the first one still works.
    for (const l of links) l.created_at = new Date(Date.now() - 5 * 60_000 - 1000).toISOString()
    r = await call({ action: 'status', email: 'mary@example.com' })
    assert.deepEqual([r.status, r.json, emails.length], [200, { state: 'link_sent' }, 3])
    assert.notEqual(tokenOf(emails[2]), token)
    assert.equal((await call({ action: 'link', token })).status, 200)

    // The email does not go: the entry hears so (it never says "sent" for nothing), and asking again right away can send.
    const gil = links.length
    resendStatus = 500
    r = await call({ action: 'status', email: 'gt@example.com' })
    assert.deepEqual([r.status, r.json, links.length], [500, { error: 'server' }, gil])
    resendStatus = 200
    r = await call({ action: 'status', email: 'gt@example.com' })
    assert.deepEqual([r.status, r.json, links.length], [200, { state: 'link_sent' }, gil + 1])
    assert.deepEqual(emails.at(-1).body.to, ['gt@example.com'])

    // A refunded Comprador da Library hears refunded (the Library shows why it is closed), capitals and spaces around the
    // email included: no link and no password box.
    const sentSoFar = emails.length
    const refundedLinks = links.filter((l) => l.email === 'refunded@example.com').length
    r = await call({ action: 'status', email: ' Refunded@Example.com ' })
    assert.deepEqual([r.status, r.json, r.cors], [200, { state: 'refunded' }, SITE])
    assert.ok(!requests.some((q) => q.method !== 'GET' || q.path.startsWith('/emails')), 'nothing written, nothing sent')
    // forgot for them: the same answer as for anyone, but no Link de senha is made and nothing is sent.
    r = await call({ action: 'forgot', email: 'refunded@example.com' })
    assert.deepEqual([r.status, r.json, r.cors], [200, { ok: true }, SITE])
    assert.ok(!requests.some((q) => q.method !== 'GET' || q.path.startsWith('/emails')), 'nothing written, nothing sent')
    assert.deepEqual([emails.length, links.filter((l) => l.email === 'refunded@example.com').length], [sentSoFar, refundedLinks])

    // forgot ("Forgot password?"): a new Link de senha to an active Comprador da Library, from The Sacred Test.
    r = await call({ action: 'forgot', email: ' Pat@Example.com' })
    assert.deepEqual([r.status, r.json, r.cors], [200, { ok: true }, SITE])
    sent = emails.at(-1)
    assert.equal(emails.length, sentSoFar + 1)
    assert.deepEqual(sent.body.to, ['pat@example.com'])
    assert.equal(sent.headers.authorization, 'Bearer sacred-key')
    assert.deepEqual([sent.body.from, sent.body.reply_to], ['The Sacred Test <support@thesacredtest.com>', 'support@thesacredtest.com'])
    assert.equal(sent.body.subject, 'Choose a new password')
    for (const part of [sent.body.text, sent.body.html]) assert.match(part, /Hi Pat,/)
    assert.match(sent.body.html, />Choose a new password</)
    for (const part of [sent.body.subject, sent.body.text, sent.body.html, sent.body.from, sent.body.reply_to]) assert.doesNotMatch(part, /nevian|golden tool|LLC|Cheyenne/i)
    r = await call({ action: 'link', token: tokenOf(sent) })
    assert.deepEqual([r.status, r.json], [200, { email: 'pat@example.com' }])
    // The same answer for everyone else, and nothing sent: no purchase, refunded, or a second ask within 5 minutes.
    for (const email of ['nobody@example.com', 'refunded@example.com', 'pat@example.com']) {
      r = await call({ action: 'forgot', email })
      assert.deepEqual([r.status, r.json], [200, { ok: true }], email)
    }
    assert.equal(emails.length, sentSoFar + 1)
    // Even when the email does not go.
    resendStatus = 500
    r = await call({ action: 'forgot', email: 'joe@example.com' })
    assert.deepEqual([r.status, r.json], [200, { ok: true }])
    resendStatus = 200
    // status without an email: 400. forgot gives its one answer whatever the email is, empty or invalid included, without
    // looking anything up.
    assert.equal((await call({ action: 'status' })).status, 400)
    for (const email of [undefined, '', '  ', 'not-an-email', 42]) {
      r = await call({ action: 'forgot', email })
      assert.deepEqual([r.status, r.json, requests.length], [200, { ok: true }, 0], String(email))
    }

    // Anything else: refused.
    r = await call({ action: 'nothing' })
    assert.deepEqual([r.status, r.json], [400, { error: 'unknown_action' }])
    for (const bad of ['not json', '[]', 'null']) assert.equal((await call(bad)).status, 400, bad)
    r = await call(null, 'GET')
    assert.equal(r.status, 405)

    // No Supabase Auth email ever (it says "Golden Tool"): accounts change only through the admin API, emails only through Resend.
    for (const p of paths) assert.match(p, /^(GET|POST|PATCH|DELETE) \/rest\/v1\/|^POST \/emails$|^(POST|PUT) \/auth\/v1\/admin\/users/, p)
    assert.ok(![...paths].some((p) => /recover|otp|magiclink|invite|generate_link/.test(p)))

    // The log never has an address, a token or a password.
    await new Promise((r) => setTimeout(r, 300))
    assert.doesNotMatch(fnOut, /example\.com|mary-link|amen-123|library-pass/)
    for (const m of emails) assert.ok(!fnOut.includes(tokenOf(m)), 'never a Link de senha in the log')

    console.log('library-account test OK')
  } catch (e) {
    console.error(fnOut)
    throw e
  } finally {
    fn.kill(); server.close()
  }
}
