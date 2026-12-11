// The Library's account (thesacredtest.com/app): what a Comprador da Library does before having a session.
// - POST JSON {action, ...} from the Library, cross-origin: CORS only for thesacredtest.com (and www), OPTIONS answered. No
//   Supabase token (verify_jwt off).
// - link {token} -> 200 {email} (to fill "Create your password") · 404 invalid · 410 used · 403 refunded.
// - set_password {token, password} -> creates the Supabase Auth account with the email confirmed, or changes the password of
//   the account that already has this email (the Golden Tool app's included); every session of that account ends (sign-up
//   is open for the app, so someone may have signed up with a buyer's email first); every Link de senha of that email stops
//   working; library_buyers.password_set_at is set. -> 200 {email}; the Library then signs in with email and password.
//   Shorter than the project's minimum -> 400 weak. Link errors as above.
// - status {email} -> 200 {state}: password (the password exists), link_sent (an active buyer without a password: a new Link
//   de senha goes by email), not_found, refunded. 500 when that email could not go.
// - forgot {email} -> a new Link de senha by email to an active buyer; 200 {ok:true} whatever happened (an empty or invalid
//   email included).
// - At most one Link de senha email per address every 5 minutes. Emails come from The Sacred Test through its Resend key;
//   never a Supabase Auth email.
// - A refunded Comprador da Library is refused by every action, in the one buyer lookup they all share.
// - Logs never carry an address, a token or a password.
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2'
import { type Email, maskEmails, sendEmail } from '../_shared/resend.ts'
import { createPasswordLink, EMAIL_RE, forgotPasswordEmail, hashToken, passwordLinkEmail, SACRED_TEST, siteCors } from '../_shared/sacred-test.ts'

const CORS = {
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info',
}
const MIN_PASSWORD = 6 // the project's minimum in Supabase Auth

type Fail = { status: number; error: string }
const SERVER: Fail = { status: 500, error: 'server' }
const REFUNDED: Fail = { status: 403, error: 'refunded' }
const INVALID: Fail = { status: 404, error: 'invalid' }

/** The Comprador da Library of this email (lowercase) while active, null when there is none. A refunded one is refused
 *  here, for every action: 403 refunded. */
async function activeBuyer(db: SupabaseClient, email: string): Promise<{ name: string; password_set_at: string | null } | null | Fail> {
  const buyer = await db.from('library_buyers').select('name, status, password_set_at').eq('email', email).maybeSingle()
  if (buyer.error) return log('buyer lookup', buyer.error.message)
  if (buyer.data && buyer.data.status !== 'active') return REFUNDED
  return buyer.data
}

/** The email of a Link de senha that can still create the password, or why not. */
async function checkLink(db: SupabaseClient, token: unknown): Promise<{ email: string } | Fail> {
  if (typeof token !== 'string' || !token) return INVALID
  const link = await db.from('library_password_links').select('email, used_at').eq('token_hash', await hashToken(token)).maybeSingle()
  if (link.error) return log('link lookup', link.error.message)
  if (!link.data) return INVALID
  if (link.data.used_at) return { status: 410, error: 'used' }
  const buyer = await activeBuyer(db, link.data.email)
  if (!buyer) return INVALID
  if ('error' in buyer) return buyer
  return { email: link.data.email }
}

function log(step: string, message: string): Fail {
  console.log(maskEmails(`library-account ${step} failed: ${message}`)) // a database or Resend error can quote the address
  return SERVER
}

async function setPassword(db: SupabaseClient, token: unknown, password: unknown): Promise<{ email: string } | Fail> {
  const link = await checkLink(db, token)
  if ('error' in link) return link
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) return { status: 400, error: 'weak' }
  const { email } = link
  // An account with this email may already exist (the Golden Tool app shares the project): change its password then.
  const existing = await db.rpc('library_auth_user_id', { p_email: email })
  if (existing.error) return log('account lookup', existing.error.message)
  const auth = existing.data
    ? await db.auth.admin.updateUserById(existing.data, { password, email_confirm: true })
    : await db.auth.admin.createUser({ email, password, email_confirm: true })
  if (auth.error) return auth.error.code === 'weak_password' ? { status: 400, error: 'weak' } : log('auth', auth.error.message)
  // Only the new password opens the account from now on: every session ends, their refresh tokens with them.
  const ended = await db.rpc('library_end_sessions', { p_user_id: auth.data.user.id })
  if (ended.error) return log('end sessions', ended.error.message)
  const now = new Date().toISOString()
  const used = await db.from('library_password_links').update({ used_at: now }).eq('email', email).is('used_at', null)
  if (used.error) return log('links update', used.error.message)
  const buyer = await db.from('library_buyers').update({ password_set_at: now, updated_at: now }).eq('email', email)
  if (buyer.error) return log('buyer update', buyer.error.message)
  console.log(`library-account password set (${existing.data ? 'existing' : 'new'} account)`)
  return { email }
}

const LINK_EVERY_MS = 5 * 60_000 // at most one Link de senha email per address in this time

/** Emails a new Link de senha, unless a link of this email was made in the last 5 minutes (asked for here, or the
 *  purchase's E-mail da Library): then nothing goes. A link whose email did not go is deleted, so asking again can send one.
 *  ponytail: two requests at the same instant can both send; a lock per email if that ever matters. */
async function sendLink(db: SupabaseClient, email: string, write: (url: string) => Email): Promise<Fail | undefined> {
  const since = new Date(Date.now() - LINK_EVERY_MS).toISOString()
  const recent = await db.from('library_password_links').select('id').eq('email', email).gte('created_at', since).limit(1)
  if (recent.error) return log('recent links', recent.error.message)
  if (recent.data.length) { console.log('library-account link email held back (one every 5 minutes)'); return undefined }
  const link = await createPasswordLink(db, email)
  if ('error' in link) return log('link insert', link.error)
  const bad = await sendEmail(SACRED_TEST, `password-link-${link.tokenHash}`, write(link.url))
  if (!bad) { console.log('library-account link email sent'); return undefined }
  await db.from('library_password_links').delete().eq('token_hash', link.tokenHash)
  return log('email', bad.msg)
}

/** What the Library's entry shows after the email. */
async function status(db: SupabaseClient, email: string): Promise<{ state: string } | Fail> {
  const buyer = await activeBuyer(db, email)
  if (!buyer) return { state: 'not_found' }
  if ('error' in buyer) return buyer === REFUNDED ? { state: 'refunded' } : buyer
  if (buyer.password_set_at) return { state: 'password' }
  return await sendLink(db, email, (url) => passwordLinkEmail(email, buyer.name, url)) ?? { state: 'link_sent' }
}

/** "Forgot password?": a new Link de senha to an active Comprador da Library; a refunded one gets nothing. The answer is the
 *  same whatever happened, so it never tells whether an email bought; failures are only logged. */
async function forgot(db: SupabaseClient, email: string): Promise<{ ok: true }> {
  const buyer = await activeBuyer(db, email)
  if (buyer && !('error' in buyer)) await sendLink(db, email, (url) => forgotPasswordEmail(email, buyer.name, url))
  return { ok: true }
}

Deno.serve(async (req) => {
  const headers = { ...CORS, ...siteCors(req) }
  const reply = (status: number, body: Record<string, unknown>) =>
    new Response(JSON.stringify(body), { status, headers: { ...headers, 'content-type': 'application/json' } })
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers })
  if (req.method !== 'POST') return reply(405, { error: 'method' })

  let body: unknown
  try { body = await req.json() } catch { return reply(400, { error: 'bad_request' }) }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return reply(400, { error: 'bad_request' })
  const f = body as Record<string, unknown>

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
  // status and forgot take the email as typed: trimmed and lowercased, like library_buyers keeps it.
  const email = typeof f.email === 'string' ? f.email.trim().toLowerCase() : ''
  let result: Record<string, unknown> | Fail
  if (f.action === 'link') result = await checkLink(db, f.token)
  else if (f.action === 'set_password') result = await setPassword(db, f.token, f.password)
  else if (f.action === 'status') result = email ? await status(db, email) : { status: 400, error: 'bad_request' }
  else if (f.action === 'forgot') result = EMAIL_RE.test(email) ? await forgot(db, email) : { ok: true }
  else return reply(400, { error: 'unknown_action' })
  return 'error' in result ? reply(result.status as number, { error: result.error }) : reply(200, result)
})
