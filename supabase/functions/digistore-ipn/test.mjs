// Runs index.ts locally (needs deno) against a stand-in for Resend and for the database, and checks each case.
// Usage: node supabase/functions/digistore-ipn/test.mjs   -> prints "ipn test OK" and "lead test OK" (sacred-lead, at the end) or throws.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PASS = 'local-test-passphrase'
const calls = [] // every request the function makes: { method, path, headers, body }
let resendStatus = 200
let resendBody = '{}'
// The stand-in sacred_leads (Leads saved from /thrive by sacred-lead): email -> name. Looking up DB_DOWN fails like a database error.
const LEADS = { 'lead@example.com': 'Mary Ann' }
const DB_DOWN = 'dbdown@example.com'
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
  assert.deepEqual([r.status, r.text, r.emails.length, r.db.length, r.lookups.length], [200, 'OK', 1, 0, 1])
  assert.equal(r.lookups[0].headers.authorization, 'Bearer test-role')
  const lib = r.emails[0]
  assert.deepEqual(lib.body.to, ['lead@example.com'])
  assert.equal(lib.headers.authorization, 'Bearer sacred-key')
  assert.equal(lib.headers['idempotency-key'], 'library-ORDER2')
  assert.equal(lib.body.from, 'The Sacred Test <support@thesacredtest.com>')
  assert.equal(lib.body.reply_to, 'support@thesacredtest.com')
  assert.equal(lib.body.subject, 'Your Library is ready')
  const link = 'https://thesacredtest.com/app/welcome/#name=Mary%20Ann&email=lead%40example.com'
  assert.ok(lib.body.text.includes(link), 'the personal Library link in the text')
  assert.equal(lib.body.html.split(`href="${link}"`).length - 1, 2, 'a button and a plain link to the personal Library link')
  for (const part of [lib.body.text, lib.body.html]) assert.match(part, /Hi Mary Ann,/)
  for (const part of [lib.body.subject, lib.body.text, lib.body.html, lib.body.from, lib.body.reply_to]) assert.doesNotMatch(part, /nevian/i)
  for (const part of [lib.body.text, lib.body.html]) assert.doesNotMatch(part, /golden tool|LLC|Cheyenne/i)

  // Capitals and spaces around the email at checkout still find the Lead.
  r = await ipn({ ...sale, email: '  LEAD@Example.COM ', order_id: 'ORDER3' })
  assert.deepEqual([r.status, r.emails.length, r.emails[0].headers['idempotency-key']], [200, 1, 'library-ORDER3'])
  assert.deepEqual(r.emails[0].body.to, ['lead@example.com'])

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

  // A refund of the app itself, and a product that is not ours: accepted, nothing done.
  r = await ipn({ ...sale, event: 'on_refund' })
  assert.deepEqual([r.status, r.emails.length, r.db.length], [200, 0, 0])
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
  resendStatus = 200
  resendBody = '{}'

  // The log says which email went out, and the order, never the address.
  await new Promise((r) => setTimeout(r, 300)) // the function's last lines reach `out` a moment after its answers
  assert.match(out, /email=golden_tool sent order=ORDER1 /)
  assert.match(out, /email=library sent order=ORDER2 /)
  assert.match(out, /email failed email=library order=ORDER2 retry=false: 409/)
  assert.doesNotMatch(out, /example\.com/i)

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
  async function send(body, method = 'POST') {
    writes.length = 0
    const res = await fetch(leadUrl, { method, body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined, headers: { 'content-type': 'text/plain;charset=UTF-8' } })
    return { status: res.status, cors: res.headers.get('access-control-allow-origin'), writes: [...writes] }
  }
  const thrive = {
    funnel: 'flourish_en', email: '  Lead@Example.COM ', name: 'Ann', answers: [7, 2, 1], balance: 7, unlocked: ['a'],
    tracking: { utm_source: 'FB', fbclid: 'abc' }, lang: 'en-US', tz: 'America/New_York', page: '/thrive/',
  }
  try {
    // Saved: email in lowercase without the spaces, the name, the time. The quiz, tracking and anything else are dropped.
    let r = await send(thrive)
    assert.deepEqual([r.status, r.cors, r.writes.length], [204, '*', 1])
    const w = r.writes[0]
    const u = new URL(w.path, 'http://x')
    assert.equal(u.pathname, '/rest/v1/sacred_leads')
    assert.equal(u.searchParams.get('on_conflict'), 'email')
    assert.match(w.headers.prefer, /resolution=merge-duplicates/)
    assert.equal(w.headers.authorization, 'Bearer test-role')
    assert.deepEqual(Object.keys(w.body).sort(), ['email', 'name', 'updated_at'])
    assert.deepEqual([w.body.email, w.body.name], ['lead@example.com', 'Ann'])
    assert.ok(Math.abs(Date.parse(w.body.updated_at) - Date.now()) < 60_000, 'updated_at is now')

    // The same email again: the newer name replaces the old one (upsert on email).
    r = await send({ ...thrive, email: 'lead@example.com', name: 'Annie' })
    assert.deepEqual([r.status, r.writes.length, r.writes[0].body.name, r.writes[0].body.email], [204, 1, 'Annie', 'lead@example.com'])
    assert.match(r.writes[0].headers.prefer, /resolution=merge-duplicates/)

    // The name: the characters the page strips are stripped here too, at most 60 characters. A missing name is saved empty.
    r = await send({ email: 'lead@example.com', name: ` <b>"Jo&\`${'x'.repeat(80)}` })
    assert.equal(r.status, 204)
    assert.equal(r.writes[0].body.name, `bJo${'x'.repeat(57)}`)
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
