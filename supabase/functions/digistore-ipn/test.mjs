// Runs index.ts locally (needs deno) against a stand-in for Resend and for the database, and checks each case.
// Usage: node supabase/functions/digistore-ipn/test.mjs   -> prints "ipn test OK" or throws.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PASS = 'local-test-passphrase'
const calls = [] // every request the function makes: { path, headers, body }
let resendStatus = 200
const stub = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c)).on('end', () => {
    calls.push({ path: req.url, headers: req.headers, body: JSON.parse(raw || 'null') })
    res.writeHead(req.url === '/emails' ? resendStatus : 201, { 'content-type': 'application/json' }).end('{}')
  })
})
await new Promise((r) => stub.listen(0, '127.0.0.1', r))
const stubUrl = `http://127.0.0.1:${stub.address().port}`

const fn = spawn('deno', ['run', '--allow-net', '--allow-env', join(dirname(fileURLToPath(import.meta.url)), 'index.ts')], {
  env: {
    ...process.env, DENO_NO_PACKAGE_JSON: '1', DIGISTORE_IPN_PASSPHRASE: PASS, RESEND_API_KEY: 'test-key', RESEND_API_URL: `${stubUrl}/emails`,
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
  return { status: res.status, text: await res.text(), emails: calls.filter((c) => c.path === '/emails'), db: calls.filter((c) => c.path !== '/emails') }
}
const sale = { event: 'on_payment', email: 'Buyer@Example.com', order_id: 'ORDER1', product_id: '1', product_name: 'Golden Tool', address_first_name: '<b>Ann', api_mode: 'test' }

try {
  let r = await ipn(sale, { signed: false })
  assert.equal(r.status, 403); assert.equal(r.emails.length, 0)

  r = await ipn({ event: 'connection_test' })
  assert.deepEqual([r.status, r.text], [200, 'OK'])

  // The app itself: one email to the buyer, nothing written.
  r = await ipn(sale)
  assert.deepEqual([r.status, r.text, r.emails.length, r.db.length], [200, 'OK', 1, 0])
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

  console.log('ipn test OK')
} catch (e) {
  console.error(out)
  throw e
} finally {
  fn.kill(); stub.close()
}
