// Digistore24 IPN -> Golden Tool: the access email for the app itself (the E-mail da Library when the buyer is a Lead of
// The Sacred Test), entitlements for the add-ons.
// Contract (Digistore24 IPN guide + official ipn_receiver.php example):
//   https://www.digistore24.com/download/ipn/examples/ipn/digistore_ipn.pdf
//   https://www.digistore24.com/download/ipn/examples/ipn/ipn_receiver.php
// - POST, application/x-www-form-urlencoded. Fields used: event, email, product_id, product_name, order_id,
//   address_first_name, api_mode. An order with upsells sends one call per item, all with the same order_id.
// - sha_sign = UPPERCASE hex SHA-512 over, for each key sorted ascending (sha_sign excluded, empty values
//   skipped): `KEY=value` + passphrase, concatenated with no separator. Passphrase is the IPN "SHA512" setting.
// - Response body must be the text "OK".
// ponytail: nested/array params (key[sub]) are signed under their literal key; Digistore24 does not send them for these events.
import { createClient } from 'jsr:@supabase/supabase-js@2'

// 'app' is Golden Tool itself: it writes no entitlement, its payment sends the access email (or the E-mail da Library).
// 'lifetime' is Unlimited Access: the included access of the app never ends.
type Kind = 'app' | 'all' | 'debts' | 'goals' | 'reports' | 'lifetime'
const KINDS: readonly string[] = ['app', 'all', 'debts', 'goals', 'reports', 'lifetime']
// Used when a product id is not in DIGISTORE_PRODUCT_MAP: the product's name in Digistore24. Add-ons first, "Golden Tool" last.
const BY_NAME: readonly [RegExp, Kind][] = [[/unlimited/i, 'lifetime'], [/freedom/i, 'debts'], [/goals/i, 'goals'], [/vision/i, 'reports'], [/golden\s*tool/i, 'app']]
const APP_URL = 'https://app.thegoldentool.us/'

const OK = () => new Response('OK', { status: 200, headers: { 'content-type': 'text/plain' } })
const fail = (status: number, msg: string) => new Response(msg, { status, headers: { 'content-type': 'text/plain' } })

const hex = (buf: ArrayBuffer): string =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()

async function sign(fields: Record<string, string>, passphrase: string): Promise<string> {
  let s = ''
  for (const k of Object.keys(fields).sort()) {
    if (k === 'sha_sign' || k === 'SHASIGN' || fields[k] === '') continue
    s += `${k}=${fields[k]}${passphrase}`
  }
  return hex(await crypto.subtle.digest('SHA-512', new TextEncoder().encode(s)))
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}

async function parseBody(req: Request): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  if ((req.headers.get('content-type') ?? '').includes('application/json')) {
    const j: unknown = await req.json()
    if (typeof j !== 'object' || j === null) throw new Error('bad json')
    for (const [k, v] of Object.entries(j)) if (v !== null && v !== undefined && typeof v !== 'object') out[k] = String(v)
  } else {
    for (const [k, v] of await req.formData()) if (typeof v === 'string') out[k] = v
  }
  return out
}

function productMap(): Record<string, Kind> {
  try {
    const m: unknown = JSON.parse(Deno.env.get('DIGISTORE_PRODUCT_MAP') ?? '{}')
    const out: Record<string, Kind> = {}
    if (typeof m === 'object' && m !== null)
      for (const [id, kind] of Object.entries(m)) if (typeof kind === 'string' && KINDS.includes(kind)) out[id.trim()] = kind as Kind
    return out
  } catch {
    return {}
  }
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

// Each product sends from its own domain with its own Resend key (a key that can send only from that domain).
type Sender = { keyEnv: string; fromEnv: string; from: string; replyTo: string }
const GOLDEN_TOOL: Sender = { keyEnv: 'RESEND_API_KEY', fromEnv: 'ACCESS_EMAIL_FROM', from: 'Golden Tool <office@thegoldentool.us>', replyTo: 'office@nevian.io' }
const SACRED_TEST: Sender = { keyEnv: 'SACRED_TEST_RESEND_API_KEY', fromEnv: 'SACRED_TEST_EMAIL_FROM', from: 'The Sacred Test <support@thesacredtest.com>', replyTo: 'support@thesacredtest.com' }
const LIBRARY_URL = 'https://thesacredtest.com/app/welcome/'
type EmailError = { retry: boolean; msg: string }

/** Sends one email through Resend. Returns undefined when sent, otherwise what went wrong and whether trying again can help. */
async function sendEmail(sender: Sender, idempotencyKey: string, email: { to: string; subject: string; text: string; html: string }): Promise<EmailError | undefined> {
  const key = Deno.env.get(sender.keyEnv)
  if (!key) return { retry: true, msg: `${sender.keyEnv} not set` }
  try {
    const res = await fetch(Deno.env.get('RESEND_API_URL') ?? 'https://api.resend.com/emails', {
      method: 'POST',
      // The key makes a repeated call for the same order (a Digistore24 retry) send nothing twice.
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
      body: JSON.stringify({
        from: Deno.env.get(sender.fromEnv) ?? sender.from,
        to: [email.to], reply_to: sender.replyTo, subject: email.subject, text: email.text, html: email.html,
      }),
    })
    if (res.ok) return undefined
    const body = await res.text()
    // 422 is Resend refusing the message itself (an address that cannot receive). A 409 other than
    // concurrent_idempotent_requests is the order's idempotency key already used for another message (Digistore24 calling
    // again after the Lead changed their name): the first email went out. Either way the same call again fails the same way.
    // Anything else (service down, rate limit, a key that stopped working, the first call with this key still sending) can
    // succeed later, so Digistore24 must call again.
    const final = res.status === 422 || (res.status === 409 && !body.includes('concurrent_idempotent_requests'))
    return { retry: !final, msg: `${res.status} ${body.slice(0, 200)}` }
  } catch (e) {
    return { retry: true, msg: String(e) }
  }
}

/** The Golden Tool access email. */
function sendAccessEmail(to: string, firstName: string, orderId: string): Promise<EmailError | undefined> {
  const hi = firstName ? `Hi ${firstName},` : 'Hi,'
  const text = `${hi}

Thank you for your order. Your Golden Tool access is ready.

Open Golden Tool: ${APP_URL}

Sign in with this email address: ${to}
The first time, you get a one-time code by email, then you create your password.

Need help? Reply to this email or write to office@nevian.io.

Order ${orderId}
Golden Tool is a product of Nevian Enterprise LLC, 525 Randall Ave, Ste 100-865, Cheyenne, WY 82001, United States.
`
  const html = `<!doctype html><html lang="en"><body style="margin:0;padding:0;background:#f5f5f7">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f7"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e5e5e7;border-radius:12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Helvetica Neue',Arial,sans-serif;color:#0b0b0c">
<tr><td style="padding:32px 32px 8px;font-size:15px;font-weight:600">Golden Tool</td></tr>
<tr><td style="padding:8px 32px 0;font-size:24px;line-height:1.25;font-weight:600">Your access is ready</td></tr>
<tr><td style="padding:16px 32px 0;font-size:16px;line-height:1.5">${esc(hi)}<br>Thank you for your order. Open Golden Tool with the button below.</td></tr>
<tr><td style="padding:24px 32px 0"><a href="${APP_URL}" style="display:inline-block;background:#0b0b0c;color:#ffffff;text-decoration:none;font-size:16px;font-weight:600;padding:14px 28px;border-radius:10px">Open Golden Tool</a></td></tr>
<tr><td style="padding:24px 32px 0;font-size:16px;line-height:1.5">Sign in with this email address: <b>${esc(to)}</b><br>The first time, you get a one-time code by email, then you create your password.</td></tr>
<tr><td style="padding:24px 32px 0;font-size:14px;line-height:1.5;color:#6e6e73">Button not working? Copy this link: <a href="${APP_URL}" style="color:#6e6e73">${APP_URL}</a><br>Need help? Reply to this email or write to <a href="mailto:office@nevian.io" style="color:#6e6e73">office@nevian.io</a>.</td></tr>
<tr><td style="padding:24px 32px 32px;font-size:12px;line-height:1.5;color:#6e6e73">Order ${esc(orderId)}<br>Golden Tool is a product of Nevian Enterprise LLC, 525 Randall Ave, Ste 100-865, Cheyenne, WY 82001, United States.</td></tr>
</table></td></tr></table></body></html>`
  return sendEmail(GOLDEN_TOOL, `access-${orderId}`, { to, subject: 'Your Golden Tool access', text, html })
}

/** The E-mail da Library, for a Lead of The Sacred Test: the personal link opens the Library with the Lead's name and email.
 *  Only The Sacred Test in it: no Nevian, no Golden Tool, no company footer. */
function sendLibraryEmail(to: string, name: string, orderId: string): Promise<EmailError | undefined> {
  // Built only from encodeURIComponent output, which has no character to escape in an HTML attribute or text.
  const link = `${LIBRARY_URL}#name=${encodeURIComponent(name)}&email=${encodeURIComponent(to)}`
  const hi = name ? `Hi ${name},` : 'Hi,'
  const text = `${hi}

Thank you for your order. Your Library is ready, and it opens with your name on it.

Open your Library: ${link}

No password. Nothing to download. It opens right in your browser.
To come back later, type thesacredtest.com/app in your browser.

Need help? Reply to this email.

Order ${orderId}
`
  const html = `<!doctype html><html lang="en"><body style="margin:0;padding:0;background:#f5f5f7">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f7"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e5e5e7;border-radius:12px;font-family:Georgia,'Times New Roman',serif;color:#1a1206">
<tr><td style="padding:32px 32px 8px;font-size:15px;font-weight:600">The Sacred Test</td></tr>
<tr><td style="padding:8px 32px 0;font-size:24px;line-height:1.25;font-weight:600">Your Library is ready</td></tr>
<tr><td style="padding:16px 32px 0;font-size:16px;line-height:1.5">${esc(hi)}<br>Thank you for your order. Your Library opens with your name on it. Tap the button below.</td></tr>
<tr><td style="padding:24px 32px 0"><a href="${link}" style="display:inline-block;background:#e0a91d;color:#1a1206;text-decoration:none;font-size:16px;font-weight:600;padding:14px 28px;border-radius:10px">Open My Library</a></td></tr>
<tr><td style="padding:24px 32px 0;font-size:16px;line-height:1.5">No password. Nothing to download. It opens right in your browser.<br>To come back later, type <b>thesacredtest.com/app</b> in your browser.</td></tr>
<tr><td style="padding:24px 32px 0;font-size:14px;line-height:1.5;color:#6e6e73">Button not working? Copy this link: <a href="${link}" style="color:#6e6e73;word-break:break-all">${link}</a><br>Need help? Reply to this email.</td></tr>
<tr><td style="padding:24px 32px 32px;font-size:12px;line-height:1.5;color:#6e6e73">Order ${esc(orderId)}</td></tr>
</table></td></tr></table></body></html>`
  return sendEmail(SACRED_TEST, `library-${orderId}`, { to, subject: 'Your Library is ready', text, html })
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return fail(405, 'Method Not Allowed')

  let f: Record<string, string>
  try { f = await parseBody(req) } catch { return fail(400, 'Bad body') }

  const passphrase = Deno.env.get('DIGISTORE_IPN_PASSPHRASE') ?? ''
  if (passphrase) {
    const expected = await sign(f, passphrase)
    if (!safeEqual(expected, (f.sha_sign ?? '').toUpperCase())) {
      // Names only, no values: enough to tell a missing signature from a passphrase that differs.
      console.log(`ipn rejected: bad signature event=${f.event ?? '?'} order=${f.order_id ?? '?'} sha_sign_len=${(f.sha_sign ?? '').length} type=${req.headers.get('content-type') ?? '?'} keys=${Object.keys(f).sort().join(',')}`)
      return fail(403, 'Invalid signature')
    }
  } else if (Deno.env.get('ALLOW_UNSIGNED_IPN') !== 'true') {
    console.log('ipn rejected: no passphrase configured')
    return fail(403, 'Signature verification not configured')
  }

  const event = f.event ?? ''
  if (event === 'connection_test') return OK()

  const grant = event === 'on_payment'
  const revoke = event === 'on_refund' || event === 'on_chargeback' || event === 'on_payment_missed'
  if (!grant && !revoke) { console.log(`ipn ignored event=${event}`); return OK() }

  const product = productMap()[(f.product_id ?? '').trim()] ?? BY_NAME.find(([re]) => re.test(f.product_name ?? ''))?.[1]
  if (!product) { console.log(`ipn ignored: unknown product_id=${f.product_id ?? ''} name=${f.product_name ?? ''} event=${event}`); return OK() }

  const email = (f.email ?? '').trim().toLowerCase()
  const order_id = (f.order_id ?? '').trim()
  // order_id is part of the unique key; NULLs would never conflict, so refuse rather than duplicate.
  if (!email || !order_id) { console.log(`ipn bad: missing email/order_id event=${event}`); return fail(400, 'Missing email or order_id') }

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })

  if (product === 'app') {
    if (!grant) { console.log(`ipn ${event} for the app itself: nothing to change order=${order_id}`); return OK() }
    // A Lead (the same email given at /thrive) gets the E-mail da Library; anyone else gets Golden Tool (ADR 0003 of
    // sacred-test-site). Logs name the email sent, never the address.
    const { data: lead, error } = await db.from('sacred_leads').select('name').eq('email', email).maybeSingle()
    if (error) {
      // Never the Golden Tool email instead: the buyer may be a Lead. Non-OK so Digistore24 retries.
      console.log(`ipn db error looking up the lead order=${order_id}: ${error.message}`)
      return fail(500, 'DB error')
    }
    const { emailKind, bad } = lead
      ? { emailKind: 'library', bad: await sendLibraryEmail(email, lead.name ?? '', order_id) }
      : { emailKind: 'golden_tool', bad: await sendAccessEmail(email, (f.address_first_name ?? '').trim(), order_id) }
    if (bad) {
      console.log(`ipn email failed email=${emailKind} order=${order_id} retry=${bad.retry}: ${bad.msg}`)
      return bad.retry ? fail(500, 'Email error') : OK() // non-OK so Digistore24 retries
    }
    console.log(`ipn on_payment -> email=${emailKind} sent order=${order_id} mode=${f.api_mode ?? '?'}`)
    return OK()
  }

  const status = grant ? 'active' : 'refunded'
  const { error } = await db.from('entitlements').upsert({ email, product, order_id, status }, { onConflict: 'email,product,order_id' })
  if (error) {
    console.log(`ipn db error event=${event} order=${order_id}: ${error.message}`)
    return fail(500, 'DB error') // non-OK so Digistore24 retries
  }
  console.log(`ipn ${event} -> ${status} product=${product} order=${order_id} mode=${f.api_mode ?? '?'}`)
  return OK()
})
